"""Persist a local Codex conversation in a caller-authorized workspace."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import threading
from uuid import UUID

_DEFAULT = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
_TEST = re.compile(r'\b(?:pytest|unittest|vitest|jest|ctest|xcodebuild\s+test|(?:cargo|go|flutter|npm|pnpm|yarn)\s+(?:run\s+)?test)\b|--test\b')

def _local_path():
    # launchd supplies a minimal path. Never source shell profiles or pass
    # through the user's credential-bearing environment to expand it.
    roots = ('/opt/homebrew/opt/node@24/bin', '/opt/homebrew/bin', '/opt/homebrew/sbin',
             '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
             '/opt/homebrew/opt/go@1.26/bin', '/opt/homebrew/opt/python@3.13/libexec/bin',
             '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home/bin',
             '/opt/homebrew/share/google-cloud-sdk/bin')
    user = ('.local/bin', 'bin', '.cargo/bin', 'go/bin', '.elan/bin', '.orbstack/bin',
            'Developer/flutter/bin', '.pub-cache/bin', 'Library/Android/sdk/platform-tools',
            'Library/Android/sdk/cmdline-tools/latest/bin')
    paths = [*roots, *(str(Path.home()/name) for name in user)]
    return os.pathsep.join(path for path in paths if os.pathsep not in path and Path(path).is_dir())


def _uuid(value):
    if not isinstance(value,str) or not re.fullmatch('[a-f0-9-]{36}',value) or str(UUID(value))!=value:
        raise ValueError('codex_bad_session')
    return value

def _check_scope(session,read_only,network,ephemeral,permission,owner_tools=False):
    # Explicit trusted caller capability, never inferred from model output or a network grant.
    if type(owner_tools) is not bool or (owner_tools and
            (read_only is not False or network is not True or not callable(permission))):
        raise ValueError('codex_owner_scope')
    if type(ephemeral) is not bool or (ephemeral and ((not owner_tools and read_only is not True) or session is not None)):
        raise ValueError('codex_ephemeral_scope')
    if type(network) is not bool or (network and (read_only or not callable(permission))):
        raise ValueError('codex_network_scope')

def run(cwd: Path, prompt: str, choice: dict, session: str | None, event, *, permission=None, read_only=False, network=False, ephemeral=False, on_created=None, owner_tools=False):
    """Caller binds UUID and workspace to one initiator and serializes turns."""
    _check_scope(session,read_only,network,ephemeral,permission,owner_tools)
    if on_created is not None and (not callable(on_created) or session or ephemeral or not (read_only or owner_tools)):
        raise ValueError('codex_session_callback_scope')
    root=cwd.resolve(strict=True)
    if not root.is_dir() or not prompt.strip():
        raise ValueError('codex_invalid_request')
    binary=Path(os.environ.get('PDT_CODEX_BIN') or _DEFAULT)
    if not binary.is_absolute() or not binary.is_file():
        raise RuntimeError('codex_unavailable')
    model,effort=choice['model'],choice['effort']
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*',model) or not re.fullmatch(r'[a-z]+',effort):
        raise ValueError('codex_bad_choice')
    args=[str(binary),'-a','never','exec','--sandbox','workspace-write',
          '--web-search','disabled','--json','-C',str(root)]
    if session is not None:
        args+=['resume']
    args+=['--model',model,'--effort',effort,'--skip-git-repo-check']
    if session is not None:
        args+=[_uuid(session)]
    args+=['-']
    env={k:os.environ[k] for k in ('HOME','LANG','PATH','USER','TMPDIR','CODEX_HOME') if k in os.environ}
    if network:
        env['PATH']=_local_path()
    sid,answer,done=None,None,False
    if read_only:
        permission=lambda _:False
    if permission is not None:
        args=[str(binary),'app-server']
        if read_only:
            for feature in ('hooks','plugins','apps','shell_tool','unified_exec','memories','multi_agent'):
                args+=['--disable',feature]
    # Some launchd sessions stall on getcwd before the first RPC in Documents.
    # The official thread/start or resume sets and verifies the actual project.
    bootstrap=Path.home() if owner_tools and root.is_relative_to(Path.home()/'Documents') else root
    with subprocess.Popen(args,cwd=bootstrap,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        timer=threading.Timer(1800,proc.kill)
        timer.daemon=True
        timer.start()
        try:
            if permission is not None:
                return _server(proc,root,prompt,model,effort,session,event,permission,read_only=read_only,network=network,ephemeral=ephemeral,on_created=on_created,owner_tools=owner_tools)
            proc.stdin.write(prompt.encode('utf-8'))
            proc.stdin.close()
            for line in proc.stdout:
                obj=json.loads(line)
                kind=obj.get('type')
                if kind=='thread.started':
                    sid=_uuid(obj['thread_id'])
                    if session is not None and sid!=session:
                        raise RuntimeError('codex_session_mismatch')
                elif kind=='turn.failed':
                    raise RuntimeError('codex_turn_failed')
                elif kind=='turn.completed':
                    done=True
                elif kind=='item.completed':
                    item=obj.get('item',{})
                    typ=item.get('type')
                    if typ=='command_execution':
                        event('test' if _TEST.search(item.get('command','')) else 'command')
                    elif typ=='file_change' and item.get('status')=='completed':
                        event('edit')
                    elif typ=='agent_message' and item.get('phase') in ('final_answer',None):
                        answer=item.get('text')
            if proc.wait()!=0 or not sid or not done or not isinstance(answer,str) or not answer.strip():
                raise RuntimeError('codex_incomplete')
            return sid,answer.strip()
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.kill()


def _relative(root, raw):
    if not isinstance(raw, str) or not raw or not raw.isprintable():
        raise ValueError('codex_bad_path')
    path = root / raw
    if path.resolve() != path:
        raise ValueError('codex_indirect_path')
    return str(path.relative_to(root))


def _review(root, method, params, changes, permission):
    # A retry can be a request for an unsandboxed command, even with identical text.
    if any(params.get(k) is not None for k in (
        'approvalId', 'reason', 'grantRoot', 'networkApprovalContext',
        'proposedNetworkPolicyAmendments', 'additionalPermissions',
    )):
        return False
    try:
        if method == 'item/commandExecution/requestApproval':
            if params.get('kind','command') != 'command' or params.get('environmentId') not in (None,'local'):
                return False
            if 'availableDecisions' in params and 'accept' not in params['availableDecisions']:
                return False
            if _relative(root,params['cwd']) != '.':
                return False
            kind, detail = 'command', params['command']
        elif method == 'item/fileChange/requestApproval':
            files = []
            if not changes:
                return False
            for change in changes:
                action = change['kind']['type']
                if action not in ('add','update','delete'):
                    return False
                path = _relative(root,change['path'])
                dest = change['kind'].get('move_path') or change['kind'].get('movePath')
                if dest:
                    path += ' → ' + _relative(root,dest)
                files.append(action+' '+json.dumps(path,ensure_ascii=False))
            digest = hashlib.sha256(json.dumps(changes,sort_keys=True).encode()).hexdigest()
            kind, detail = 'edit', ', '.join(files)+' · SHA256 '+digest
        else:
            return False
    except (ValueError,KeyError,OSError,RuntimeError,TypeError,AttributeError):
        return False
    return (isinstance(detail,str) and detail.isprintable() and 0 < len(detail) <= 1200
            and '/Users/' not in detail and permission({'kind':kind,'detail':detail}) is True)


def _server(proc, root, prompt, model, effort, session, event, permission, *, read_only=False, network=False, ephemeral=False, on_created=None, owner_tools=False):
    _check_scope(session,read_only,network,ephemeral,permission,owner_tools)
    # One official stdio connection per turn. Never grant a persistent policy amendment.
    def send(**msg):
        proc.stdin.write((json.dumps(dict(jsonrpc='2.0',**msg))+'\n').encode())
        proc.stdin.flush()

    def call(i, method, params):
        send(id=i,method=method,params=params)
        for line in proc.stdout:
            obj = json.loads(line)
            if 'method' in obj:
                if 'id' in obj:
                    send(id=obj['id'],error={'code':-32601,'message':'Unsupported request'})
                continue
            if obj.get('id') == i and 'result' in obj:
                return obj['result']
            if (owner_tools and session and method=='thread/resume' and obj.get('id')==i
                    and 'already has an active writer' in str(obj.get('error',{}))):
                return None
            raise RuntimeError('codex_request_failed')
        raise RuntimeError('codex_disconnected')

    call(1,'initialize',{'clientInfo':{'name':'paperclip_discord_team','version':'1.0'}})
    send(method='initialized',params={})
    options = dict(cwd=str(root),model=model,approvalPolicy='on-request' if network else 'untrusted',approvalsReviewer='user',
                   sandbox='workspace-write',config={'web_search':'live' if network else 'disabled','sandbox_workspace_write':{'network_access':network}})
    if read_only:
        options.update(approvalPolicy='never',sandbox='read-only',
                       config={'web_search':'disabled','mcp_servers':{}},
                       developerInstructions='Use only the supplied text. No tools, files, network or commands.')
    if owner_tools:
        options.update(approvalPolicy='never',sandbox='danger-full-access',config={'web_search':'live'})
    if ephemeral:
        options['ephemeral']=True
    if session:
        options.update(threadId=session,excludeTurns=True)
    info = call(2,'thread/resume' if session else 'thread/start',options)
    forked = info is None
    if forked:
        # Only before any prompt has been submitted. The live App keeps its lock.
        check_thread=call(4,'thread/read',dict(threadId=session,includeTurns=False))['thread']
        if (check_thread.get('id')!=session or check_thread.get('cwd')!=str(root)
                or check_thread.get('ephemeral') or check_thread.get('status',{}).get('type')=='active'):
            raise RuntimeError('codex_busy')
        info=call(5,'thread/fork',dict(options,ephemeral=True))
        ephemeral=True
        event('fork')
    sid = _uuid(info['thread']['id'])
    sandbox = info['sandbox']
    # Refuse to send a private diff if the installed server ignored ephemeral.
    if info['thread'].get('ephemeral',False) is not ephemeral:
        raise RuntimeError('codex_persistence_mismatch')
    valid_sandbox = (sandbox.get('type') == 'dangerFullAccess' if owner_tools else
                     sandbox.get('type') == ('readOnly' if read_only else 'workspaceWrite')
                     and sandbox.get('networkAccess') is network)
    if ((session and not forked and session != sid) or (forked and session==sid) or info['cwd'] != str(root)
            or info['approvalPolicy'] != options['approvalPolicy'] or info['approvalsReviewer'] != 'user'
            or (read_only and info.get('model') != model)
            or not valid_sandbox
            or any(Path(x).resolve()!=root for x in sandbox.get('writableRoots',[]))):
        raise RuntimeError('codex_scope_mismatch')
    if on_created is not None:
        if session or ephemeral or not (read_only or owner_tools):
            raise ValueError('codex_session_callback_scope')
        on_created(sid)
    # Include the stable read-only index in owner turns, even on clients
    # that load UserPromptSubmit hooks only when a session first starts.
    reference=getattr(event,'pending_reference',None)
    if owner_tools and reference and prompt.startswith('Use your native Mac tools directly'):
        lead,sep,body=prompt.partition('\n')
        prompt=lead+'\n'+reference(session or sid)+'\n'+body
    tid = call(3,'turn/start',dict(threadId=sid,effort=effort,model=model,
                                   input=[{'type':'text','text':prompt}]))['turn']['id']
    answer = None
    edits, reviewed, cancelled = {}, set(), False
    for line in proc.stdout:
        obj = json.loads(line)
        method, p = obj.get('method'), obj.get('params',{})
        if 'id' in obj:
            if method in ('item/commandExecution/requestApproval','item/fileChange/requestApproval'):
                item_id = p.get('itemId')
                ok = (p.get('threadId') == sid and p.get('turnId') == tid and item_id
                      and item_id not in reviewed and obj['id'] not in reviewed)
                reviewed.update([item_id,obj['id']])
                accepted = not cancelled and ok and _review(root,method,p,edits.pop(item_id,None),permission)
                cancelled = not accepted
                send(id=obj['id'],result={'decision':'accept' if accepted else 'cancel'})
            else:
                send(id=obj['id'],error={'code':-32601,'message':'Unsupported request'})
            continue
        if p.get('threadId') != sid:
            continue
        if method == 'turn/completed' and p['turn']['id'] == tid:
            if read_only and cancelled:
                raise RuntimeError('codex_tool_denied')
            if cancelled and p['turn']['status'] in ('interrupted','completed'):
                return (session if forked else sid),'本轮权限未获批准，已取消后续操作。此前已执行的操作不会自动回滚。'
            if p['turn']['status'] == 'completed' and isinstance(answer,str) and answer.strip():
                return (session if forked else sid),answer.strip()
            raise RuntimeError('codex_turn_failed')
        if p.get('turnId') != tid:
            continue
        item = p.get('item',{})
        typ = item.get('type')
        if method == 'item/started':
            if typ == 'fileChange':
                edits[item['id']] = item.get('changes')
            if typ in ('commandExecution','fileChange','mcpToolCall','dynamicToolCall',
                       'collabAgentToolCall','webSearch','imageView','imageGeneration'):
                event('tool:'+typ)
        elif method == 'item/completed':
            if typ == 'commandExecution' and item.get('status') in ('completed','failed'):
                event('test' if _TEST.search(item.get('command','')) else 'command')
            elif typ == 'fileChange' and item.get('status') == 'completed':
                event('edit')
            elif typ == 'agentMessage' and item.get('phase') in ('final_answer',None):
                answer = item.get('text')
    raise RuntimeError('codex_incomplete')
