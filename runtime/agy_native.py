"""Local Antigravity CLI turns. Use only in an approved workspace.

The caller binds cwd, conversation IDs and model presets to the human owner.
agy command(...) is an upstream *prefix* rule. Never derive allowed_commands
from model text. Leave it empty for strict control and run tests separately.
Only event labels leave this module while a turn is in progress.
"""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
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


def _settings(commands):
    # Only the owner may opt in to these test-command families. Never use
    # wildcard grants, change global settings or auto-accept permissions.
    if not isinstance(commands, (tuple, list)) or len(commands) > 16:
        raise AgyError('invalid_commands')
    for c in commands:
        if not isinstance(c, str) or len(c) > 300 or not re.fullmatch(
            r'(?:python3(?: -B)? -m (?:unittest|pytest)|node --test|(?:pnpm|npm) test|cargo test|go test|flutter test)(?: [a-zA-Z0-9_./-]+)*', c
        ) or '..' in c or ' /' in c:
            raise AgyError('invalid_commands')
    rules = {'allow': ['command('+c+')' for c in commands]} if commands else {'ask': ['command(*)']}
    return json.dumps({'permissions': rules})


def _valid_id(s):
    try:
        return isinstance(s, str) and str(uuid.UUID(s)) == s
    except ValueError:
        return False


def run(cwd: Path, prompt: str, choice: dict, session: str | None, event, *, allowed_commands=()):
    cwd = Path(cwd).resolve(strict=True)
    if not cwd.is_dir() or not prompt.strip() or (session is not None and not _valid_id(session)):
        raise AgyError('invalid_request')
    model, effort = choice['model'], choice['effort']
    if not re.fullmatch('[a-z0-9][a-z0-9.-]{0,100}',model) or effort not in ('none','auto','low','medium','high','xhigh','max'):
        raise AgyError('invalid_model')
    target = model if effort == 'auto' else model+'-'+effort
    argv = [_binary(), '--no-server', '--sandbox', '--mode', 'accept-edits',
            '--disable-slash-commands', '--model', target, '--print-timeout', '510s',
            '--settings', _settings(allowed_commands),
            '--input-format', 'stream-json', '--output-format', 'stream-json']
    if effort != 'auto':
        argv.extend(['--effort',effort])
    if session:
        argv.extend(['--conversation',session])
    env = dict(HOME=str(Path.home()), USER=os.getenv('USER',''), LANG='en_US.UTF-8',
               PATH='/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/bin:/bin',
               AGY_CLI_DISABLE_AUTO_UPDATE='1')
    data = json.dumps({'event':'user','message':{'content':prompt}}, ensure_ascii=False)
    with subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        timer = threading.Timer(540, child.kill)
        timer.daemon = True
        timer.start()
        sid = result = None
        try:
            child.stdin.write(data.encode()+b'\n')
            child.stdin.close()
            while line := child.stdout.readline(8*1024*1024):
                if not line.endswith(b'\n'):
                    raise AgyError('invalid_stream',sid)
                item = json.loads(line)
                kind = item['event']
                payload = item.get(kind) or {}
                if kind == 'init':
                    actual = item.get('conversation_id')
                    if sid or not _valid_id(actual) or session and session != actual:
                        raise AgyError('session_mismatch')
                    if payload.get('model') != target:
                        raise AgyError('antigravity_model_mismatch')
                    if Path(payload.get('cwd') or '/').resolve() != cwd:
                        raise AgyError('workspace_mismatch')
                    sid = actual
                elif not sid or payload.get('conversation_id',sid) != sid or result is not None:
                    raise AgyError('invalid_stream',sid)
                elif kind == 'step_update' and payload.get('step_type') == 'tool':
                    tool = payload.get('tool_name')
                    info = payload.get('tool_info') or {}
                    state = payload.get('state')
                    if state=='ERROR' and 'permission' in str(info.get('error','')).lower():
                        raise AgyError('permission_required',sid)
                    if tool in ('run_command','execute_command'):
                        command = info.get('parameters',{}).get('CommandLine')
                        if command not in allowed_commands:
                            raise AgyError('permission_required',sid)
                        if state=='ACTIVE':
                            event('command')
                        if state=='DONE' and 'Command exited with code 0.' in info.get('output','').splitlines():
                            event('test')
                    if state=='DONE' and tool in ('write_file','write_to_file','replace_file_content','multi_replace_file_content','edit_file','sed_file','notebook_edit'):
                        event('edit')
                elif kind == 'result':
                    if payload.get('conversation_id')!=sid or payload.get('status')!='SUCCESS':
                        raise AgyError('agy_turn_failed',sid)
                    result = (payload.get('response') or '').strip()
            if child.wait()!=0 or not sid or not result:
                raise AgyError('agy_turn_failed',sid)
            return sid,result
        except (OSError,ValueError,KeyError,TypeError,AttributeError) as exc:
            raise AgyError('invalid_stream',sid) from exc
        finally:
            timer.cancel()
            if child.poll() is None:
                child.kill()
