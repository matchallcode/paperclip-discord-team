"""Persist a local Codex conversation in a caller-authorized workspace."""
import json
import os
from pathlib import Path
import re
import subprocess
import threading
from uuid import UUID

_DEFAULT = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
_TEST = re.compile(r'\b(?:pytest|unittest|vitest|jest|ctest|xcodebuild\s+test|(?:cargo|go|flutter|npm|pnpm|yarn)\s+(?:run\s+)?test)\b|--test\b')

def _uuid(value):
    if not isinstance(value,str) or not re.fullmatch('[a-f0-9-]{36}',value) or str(UUID(value))!=value:
        raise ValueError('codex_bad_session')
    return value

def run(cwd: Path, prompt: str, choice: dict, session: str | None, event):
    """Caller binds UUID and workspace to one initiator and serializes turns."""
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
    sid,answer,done=None,None,False
    with subprocess.Popen(args,cwd=root,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        timer=threading.Timer(1800,proc.kill)
        timer.daemon=True
        timer.start()
        try:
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
