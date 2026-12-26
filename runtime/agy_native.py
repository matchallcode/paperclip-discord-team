"""One sandboxed Antigravity ACP process per approved workspace turn."""
from contextlib import contextmanager, nullcontext
import fcntl
import tempfile
import stat
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import sys
import uuid


class AgyError(RuntimeError):
    def __init__(self, reason, session=None):
        super().__init__(reason)
        self.session = session


def _binary():
    configured = os.getenv('PDT_AGY_BIN')
    path = Path(configured) if configured else Path(__file__).resolve().parents[1] / 'agy/standalone/agy'
    if not configured and not path.is_file():
        path = Path(shutil.which('agy') or '')
    if not path.is_absolute() or not path.is_file() or not os.access(path, os.X_OK):
        raise AgyError('agy_missing')
    return str(path)


def _valid_id(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except ValueError:
        return False


_EDITS = {'write_file', 'write_to_file', 'replace_file_content',
          'multi_replace_file_content', 'edit_file', 'sed_file', 'notebook_edit'}
_TEST = re.compile(r'^(?:python3?(?: -B)? -m (?:unittest|pytest)|pytest|node --test|'
                   r'(?:pnpm|npm|yarn|cargo|go|flutter) (?:run )?test)(?:\s|$)')


def _relative(cwd, path):
    if not isinstance(path, str) or not path or not path.isprintable():
        raise ValueError('path')
    return str((cwd / path).resolve().relative_to(cwd))


def _preview(cwd, tool):
    """No generated descriptions, project contents or absolute paths on Discord."""
    name = tool.get('name')
    args = tool.get('rawInput', tool.get('args'))
    if not isinstance(args, dict) or args != tool.get('args', args):
        return None
    if name in ('run_command', 'execute_command') and tool.get('kind') == 'execute':
        command = args.get('CommandLine')
        if (args.get('BypassSandbox', False) is not False or not isinstance(command, str) or not command.strip() or not command.isprintable()
                or '/Users/' in command or set(args) - {
                    'CommandLine', 'Cwd', 'BypassSandbox', 'WaitMsBeforeAsync', 'toolSummary', 'SafeToAutoRun',
                    'Blocking', 'Timeout', 'Description'}):
            return None
        location = _relative(cwd, args.get('Cwd', '.'))
        detail = command if location == '.' else f'[cwd={location}] {command}'
        return {'kind': 'command', 'detail': detail} if len(detail) <= 1200 else None
    if name in _EDITS and tool.get('kind') == 'edit':
        paths = {_relative(cwd, x['path']) for x in tool.get('locations', [])}
        paths.update(_relative(cwd, args[k]) for k in ('Path', 'TargetFile', 'FilePath') if k in args)
        paths.update(_relative(cwd, x['path']) for x in tool.get('content', []) if x.get('type') == 'diff')
        if len(paths) == 1 and '.' not in paths:
            digest = hashlib.sha256(json.dumps(args, sort_keys=True).encode()).hexdigest()[:12]
            return {'kind': 'edit', 'detail': f'{name} {paths.pop()} · 内容未外发 · {digest}'}
    return None


def _decide(cwd, params, permission):
    # Match the actual option IDs, never accept a remembered/always grant.
    options = params.get('options', [])
    ids = [o.get('optionId') for o in options]
    kinds = [o.get('kind') for o in options]
    if (not all(isinstance(i, str) and i for i in ids) or len(ids) != len(set(ids))
            or kinds.count('allow_once') != 1 or kinds.count('reject_once') != 1):
        return {'outcome': 'cancelled'}, False
    try:
        preview = _preview(cwd, params['toolCall'])
    except (ValueError, KeyError, TypeError, RuntimeError, OSError):
        preview = None
    accepted = bool(preview and permission and permission(preview) is True)
    option = ids[kinds.index('allow_once' if accepted else 'reject_once')]
    return {'outcome': 'selected', 'optionId': option}, accepted


class _ACP:
    def __init__(self, child, cwd, sid, event, permission):
        self.child, self.cwd, self.sid = child, cwd, sid
        self.event, self.permission = event, permission
        self.sent, self.handled = set(), set()
        self.denied = False
        self.messages = {}
        self.actions = []
        self.visible = None  # Only explicit local replay and desktop continuity checks opt in.

    def send(self, **data):
        self.child.stdin.write(json.dumps(dict(jsonrpc='2.0', **data)).encode() + b'\n')
        self.child.stdin.flush()

    def update(self, update):
        kind = update['sessionUpdate']
        if kind == 'agent_message_chunk':
            value = update['content']
            if value['type'] == 'text':
                self.messages.setdefault(update.get('messageId'), []).append(value['text'])
        elif kind in ('tool_call', 'tool_call_update'):
            key = update['toolCallId']
            name = update.get('name', '')
            if re.fullmatch('[a-zA-Z0-9_.-]{1,48}', name) and (key, 'tool') not in self.sent:
                self.sent.add((key, 'tool'))
                self.event('tool:' + name)
            if update.get('status') != 'completed' or (key, 'done') in self.sent:
                return
            self.sent.add((key, 'done'))
            if name in _EDITS:
                self.event('edit')
            if name in ('run_command', 'execute_command'):
                self.event('command')
                output = update.get('rawOutput')
                command = update.get('rawInput', {}).get('CommandLine', '')
                if isinstance(output, dict) and output.get('exit_code') == 0 and _TEST.match(command):
                    self.event('test')

    def rpc(self, number, method, **params):
        self.send(id=number, method=method, params=params)
        prompt = method == 'session/prompt'
        while line := self.child.stdout.readline(8 * 1024 * 1024):
            if not line.endswith(b'\n'):
                break
            obj = json.loads(line)
            if hasattr(self.child,'_pdt_activity'):
                self.child._pdt_activity.touch(obj)
            if obj.get('jsonrpc') != '2.0':
                break
            if 'method' not in obj:
                if obj.get('id') != number or 'error' in obj or not isinstance(obj.get('result'), dict):
                    raise AgyError('agy_rpc_failed', self.sid)
                return obj['result']
            data = obj.get('params', {})
            if obj['method'] in ('session/update', 'session/request_permission'):
                if self.sid is None or data.get('sessionId') != self.sid:
                    raise AgyError('session_mismatch')
            if 'id' in obj:
                if obj['method'] != 'session/request_permission' or not prompt:
                    self.send(id=obj['id'], error={'code': -32601, 'message': 'unsupported'})
                    continue
                key = data['toolCall']['toolCallId']
                if not key or key in self.handled:
                    raise AgyError('permission_replay', self.sid)
                self.handled.add(key)
                outcome, allowed = _decide(self.cwd, data, self.permission)
                self.denied |= not allowed
                self.send(id=obj['id'], result={'outcome': outcome})
            elif obj['method'] == 'session/update' and prompt:
                # session/load replays history. It is never progress for this turn.
                self.update(data['update'])
            elif obj['method'] == 'session/update' and method == 'session/load':
                item = data['update']
                if self.visible and item['sessionUpdate'] in ('user_message_chunk','agent_message_chunk'):
                    content = item.get('content', {})
                    if content.get('type') == 'text' and isinstance(content.get('text'), str):
                        self.visible(item['sessionUpdate'], item.get('messageId'), content['text'])
                if item['sessionUpdate'] in ('tool_call', 'tool_call_update') and item.get('status') == 'completed':
                    self.actions.append(dict(sessionUpdate=item['sessionUpdate'], kind=item.get('kind'),
                                             status='completed', locations=[
                        {'path': loc['path']} for loc in item.get('locations', []) if isinstance(loc.get('path'), str)
                    ]))
        raise AgyError('invalid_stream', self.sid)

    def load(self):
        init = self.rpc(1, 'initialize', protocolVersion=1, clientCapabilities={},
                        clientInfo={'name': 'paperclip-discord-team', 'version': '1'})
        if init.get('protocolVersion') != 1:
            raise AgyError('acp_version')
        params = dict(cwd=str(self.cwd), mcpServers=[])
        if self.sid:
            if not init['agentCapabilities'].get('loadSession'):
                raise AgyError('session_unavailable')
            info = self.rpc(2, 'session/load', sessionId=self.sid, **params)
        else:
            info = self.rpc(2, 'session/new', **params)
        actual = info.get('sessionId', self.sid)
        if not _valid_id(actual) or self.sid and self.sid != actual:
            raise AgyError('session_mismatch')
        self.sid = actual
        return info

    def turn(self, target, prompt, *, read_only=False, network=False, on_created=None):
        info = self.load()
        actual = self.sid
        if target not in {x['modelId'] for x in info['models']['availableModels']}:
            raise AgyError('antigravity_model_mismatch')
        mode='plan' if read_only else 'accept-edits' if network else 'default'
        if (read_only or network) and mode not in {x['id'] for x in info['modes']['availableModes']}:
            raise AgyError('agy_mode_unavailable', actual)
        self.rpc(3, 'session/set_mode', sessionId=actual, modeId=mode)
        self.rpc(4, 'session/set_model', sessionId=actual, modelId=target)
        if on_created:
            on_created(actual)
        result = self.rpc(5, 'session/prompt', sessionId=actual, prompt=[{'type': 'text', 'text': prompt}])
        if self.denied:
            raise AgyError('permission_required', actual)
        if result.get('stopReason') != 'end_turn' or not self.messages:
            raise AgyError('agy_turn_failed', actual)
        answer = ''.join(next(reversed(self.messages.values()))).strip()
        if not answer:
            raise AgyError('agy_turn_failed', actual)
        return actual, answer


@contextmanager
def desktop_guard(root):
    # Different project locks may still share the same desktop language server.
    from handoff import _private_dir
    locks = root / 'workspace-locks'
    _private_dir(locks)
    fd = os.open(locks/'antigravity-desktop', os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise AgyError('desktop_busy') from exc
        yield


class _DesktopReplay:
    """Only the last user turn and reply, in memory. ACP user IDs may be absent."""
    def __init__(self):
        self.users = 0
        self.user = self.reply = ''
        self.last = None

    def __call__(self, kind, key, text):
        if kind == 'user_message_chunk':
            if self.last != (kind, key):
                self.users += 1
                self.user = self.reply = ''
            self.user = (self.user + text)[-512:]
        elif kind == 'agent_message_chunk':
            if self.last != (kind, key):
                self.reply = ''
            self.reply += text
        self.last = (kind, key)


def run(cwd: Path, prompt: str, choice: dict, session: str | None, event, *,
        allowed_commands=(), permission=None, read_only=False, desktop=False, network=False, on_created=None, owner_tools=False):
    # The legacy keyword is accepted for compatibility. It confers no permission.
    del allowed_commands
    if type(owner_tools) is not bool or (owner_tools and
            (read_only is not False or network is not True or not callable(permission))):
        raise AgyError('agy_owner_scope')
    if type(network) is not bool or (network and (read_only or not callable(permission))):
        raise AgyError('agy_network_scope')
    cwd = Path(cwd).resolve(strict=True)
    if not cwd.is_dir() or not prompt.strip() or (session is not None and not _valid_id(session)):
        raise AgyError('invalid_request')
    model, effort = choice['model'], choice['effort']
    if not re.fullmatch('[a-z0-9][a-z0-9.-]{0,100}', model) or effort not in (
            'none', 'auto', 'low', 'medium', 'high', 'xhigh', 'max'):
        raise AgyError('invalid_model')
    target = model if effort == 'auto' else model + '-' + effort
    if ((desktop and (read_only or (not session and not callable(on_created)))) or
            (on_created is not None and (not callable(on_created) or session is not None
                                         or not (desktop or read_only or owner_tools)))):
        raise AgyError('desktop_binding_required')
    if desktop and session and owner_tools:
        from desktop_sidecar import SOCKET,turn
        if SOCKET.exists() and subprocess.run(['/usr/bin/pgrep','-x','Antigravity'],stdout=subprocess.DEVNULL).returncode==0:
            return turn(cwd,session,prompt,target,event)
    with (desktop_guard(Path(__file__).resolve().parent) if desktop else nullcontext()):
        binary = _binary() if desktop else None
        with _client(cwd, session, event, None if read_only else permission, binary=binary,
                     read_only=read_only, desktop=desktop, network=network,
                     **({'owner_tools': True} if owner_tools else {})) as client:
            if desktop:
                before = client.visible = _DesktopReplay()
            actual, answer = client.turn(target, prompt, read_only=read_only, network=network,
                                         **({"on_created": on_created} if on_created else {}))
        if desktop:
            # A successful prompt does not guarantee the App store was updated.
            # Replay in a fresh upstream process after the writer has exited.
            after = _DesktopReplay()
            try:
                replay_project(cwd, actual, binary, after, desktop=True)
            except (AgyError, OSError, subprocess.SubprocessError) as exc:
                raise AgyError('desktop_replay_unverified', actual) from exc
            if (after.users <= before.users or after.reply.strip() != answer or
                    not after.user.rstrip().endswith(prompt.rstrip()[-256:])):
                raise AgyError('desktop_replay_unverified', actual)
        return actual, answer


def replay_project(cwd, session, binary, visible=None, *, desktop=False):
    """Read only an exact CLI conversation in this project. No model requests."""
    cwd = Path(cwd).resolve(strict=True)
    if not _valid_id(session) or not Path(binary).is_absolute():
        raise AgyError('invalid_request')
    with _client(cwd, session, None, None, binary, desktop=desktop) as client:
        init = client.rpc(1, 'initialize', protocolVersion=1, clientCapabilities={},
                          clientInfo={'name': 'paperclip-discord-team', 'version': '1'})
        if init.get('protocolVersion') != 1 or not init['agentCapabilities'].get('loadSession'):
            raise AgyError('session_unavailable')
        args = {'cwd': str(cwd)}
        for i in range(1, 101):
            result = client.rpc(i+1, 'session/list', **args)
            if any(row.get('sessionId') == session and row.get('cwd') == str(cwd)
                   for row in result['sessions']):
                break
            if not result.get('nextCursor'):
                raise AgyError('session_not_in_project')
            args['cursor'] = result['nextCursor']
        else:
            raise AgyError('session_list_too_large')
        client.visible = visible
        info = client.rpc(i+2, 'session/load', sessionId=session, cwd=str(cwd), mcpServers=[])
        if info.get('sessionId', session) != session:
            raise AgyError('session_mismatch')
        return client.actions


def history(cwd, session, *, binary=None):
    """Replay completed tool locations only, without submitting a turn."""
    cwd = Path(cwd).resolve(strict=True)
    if not _valid_id(session) or not cwd.is_dir() or (binary and not Path(binary).is_absolute()):
        raise AgyError('invalid_request')
    with _client(cwd, session, None, None, binary) as client:
        client.load()
        return client.actions


@contextmanager
def _network_profile(cwd, desktop=False):
    # ACP 1.6.4 ignores global --settings. The upstream CLI profile selector
    # leaves app history in place and isolates this one turn's permissions.
    base = Path.home()/'.gemini'/('antigravity' if desktop else 'antigravity-cli')
    if base != base.resolve(strict=True) or base.stat().st_uid != os.getuid() or base.stat().st_mode & 0o022:
        raise AgyError('agy_profile_scope')
    source = (base/'cli' if desktop else base)/'settings.json'
    if source.parent != source.parent.resolve():
        raise AgyError('agy_profile_scope')
    try:
        fd = os.open(source, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    except FileNotFoundError:
        settings = {}
    else:
        with os.fdopen(fd) as f:
            st = os.fstat(f.fileno())
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid()
                    or st.st_mode & 0o022 or st.st_size > 1048576):
                raise AgyError('agy_profile_scope')
            settings = json.load(f)
    if not isinstance(settings, dict):
        raise AgyError('agy_profile_scope')
    rules = settings.get('permissions', {})
    if not isinstance(rules, dict) or not isinstance(rules.get('allow', []),list):
        raise AgyError('agy_profile_scope')
    # Keep the owner's ask/deny rules. Don't replicate saved credentials,
    # proxy settings or automatic permission grants outside the sandbox.
    if not cwd.is_absolute() or cwd.resolve(strict=True) != cwd or re.search(r'[()*?\\\[\]{}\x00-\x1f]',str(cwd)):
        raise AgyError('agy_profile_scope')
    policy = dict(rules, allow=['read_url(*)', 'write_file('+str(cwd)+')'])
    tool = 'strict' if settings.get('toolPermission') == 'strict' else 'proceed-in-sandbox'
    with tempfile.TemporaryDirectory(prefix='pdt-turn-', dir=base) as temp:
        with os.fdopen(os.open(Path(temp)/'settings.json', os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600), 'w') as f:
            json.dump(dict(toolPermission=tool,permissions=policy), f)
        yield Path(temp).name


@contextmanager
def _client(cwd, session, event, permission, binary=None, *, read_only=False, desktop=False, network=False, owner_tools=False):
    env = dict(HOME=str(Path.home()), USER=os.getenv('USER', ''), LANG='en_US.UTF-8',
               PATH='/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/bin:/bin',
               AGY_CLI_DISABLE_AUTO_UPDATE='1')
    if network:
        from dev_env import environment
        env.update(environment(cwd,owner=owner_tools))
    if type(owner_tools) is not bool or (owner_tools and
            (read_only is not False or network is not True or not callable(permission))):
        raise AgyError('agy_owner_scope')
    cmd=[binary or _binary(), 'acp', '--dangerously-skip-permissions' if owner_tools else '--sandbox', '--stdio']
    if desktop:
        # App 2.43 caches an open thread in its language server. Never start
        # writing that history with the desktop process already running.
        if sys.platform != 'darwin' or subprocess.run(
                ['/usr/bin/pgrep', '-x', 'Antigravity'], stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, timeout=5).returncode != 1:
            raise AgyError('close_antigravity_desktop')
        cmd += ['--app-data-dir', 'antigravity']
        if not network or owner_tools:
            cmd += ['--cli_dir_name', 'cli']
    if read_only:
        cmd.append('--include-default-customizations=false')
    with (_network_profile(cwd,desktop) if network and not owner_tools else nullcontext()) as profile:
        if profile:
            cmd += ['--cli_dir_name',profile]
        with _process(cmd, cwd, env, session, event, permission) as client:
            yield client


@contextmanager
def _process(cmd, cwd, env, session, event, permission):
    with subprocess.Popen(cmd, cwd=cwd, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        # Leave time for a bounded retry of read-only model turns inside
        # the parent job deadline. Interactive development keeps its full window.
        budget = 600 if '--include-default-customizations=false' in cmd else 2500
        from native_activity import NativeTimer
        timer = (NativeTimer(child) if event and '--dangerously-skip-permissions' in cmd
                 else threading.Timer(budget if event else 25, child.kill))
        timer.daemon = True
        timer.start()
        client = _ACP(child, cwd, session, event, permission)
        try:
            yield client
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            raise AgyError('invalid_stream', client.sid) from exc
        finally:
            try:
                timer.cancel()
            except TimeoutError:
                raise AgyError('native_activity_timeout', client.sid) from None
            if child.poll() is None:
                child.stdin.close()
                try:
                    child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    child.kill()
