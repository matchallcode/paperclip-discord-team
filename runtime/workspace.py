"""Project-scoped native CLI turns using the same approved team executor."""
import hashlib,json,os,sys,uuid,fcntl,re,stat
from pathlib import Path
from execute import SENSITIVE,check,Stop,emit,choice_args
from handoff import write_handoff
from agy_native import AgyError
ROOT=Path(__file__).resolve().parent

def directory(local):
    with os.fdopen(os.open(ROOT/'projects.json',os.O_RDONLY|os.O_NOFOLLOW)) as f:
        st=os.fstat(f.fileno())
        check(stat.S_ISREG(st.st_mode) and not st.st_mode&0o077 and st.st_uid==os.getuid(),'config')
        path=json.load(f)[local['alias']]
    cwd=Path(path).resolve(strict=True)
    check(str(cwd)==path and path!='/' and cwd!=Path.home() and not path.startswith('/Volumes/') and cwd.is_dir(),'scope')
    st=cwd.stat()
    pin=hashlib.sha256('\0'.join([path,str(st.st_dev),str(st.st_ino)]).encode()).hexdigest()
    check(pin==local['pin'],'changed')
    return cwd

def main(q):
    local=q['local']
    cwd=directory(local)
    role=local['role']
    choice=q['models'][role]
    choice_args(role,choice)
    sid=local['session']
    if sid:check(str(uuid.UUID(sid))==sid,'session')
    check(re.fullmatch('[0-9]{17,20}',q['thread']),'thread')
    lock=ROOT/'workspace-locks'
    lock.mkdir(mode=0o700,exist_ok=True)
    counts={}
    def event(kind):
        if kind not in ('command','edit','test'):return
        counts[kind]=counts.get(kind,0)+1
        if counts[kind]==1:emit(role=role,text={'command':'已调用本机命令工具','edit':'已调用文件编辑工具','test':'已调用测试工具'}[kind])
    with (lock/local['pin']).open('a') as f:
        try:fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise Stop('busy')
        prompt=('Work only in this approved project. Follow its instructions. Keep all existing user edits. '
                'Do not access credentials, publish, push, deploy, install services, or change external settings. '
                'Use local tools for the request. Report in Chinese what changed, test results and any blocks, '
                'without absolute paths, secrets, logs or private file contents. User request:\n'+local['prompt'])
        if role=='codex':
            from codex_native import run
            new,answer=run(cwd,prompt,choice,sid,event)
        elif role=='antigravity':
            from agy_native import run
            prompt=('Use native list_dir, view_file, write_file and edit tools for all file operations. '
                    'Never run ls, pwd, cat, shell wrappers, or any command except the following exact approved '
                    'test commands in the working directory, without cd or any extra options. '
                    'If a command is unavailable, stop and report what is missing. '
                    +json.dumps(local['commands'])+'\n'+prompt)
            new,answer=run(cwd,prompt,choice,sid,event,allowed_commands=local['commands'])
        else:raise Stop('role')
        check(str(uuid.UUID(new))==new and (not sid or new==sid),'wrong_session')
        check(directory(local)==cwd,'changed')
        text=answer.strip()
        if SENSITIVE.search(text) or str(Path.home()) in text:text='结果可能包含敏感信息，请在 Mac 客户端查看。'
        exported=True
        try:write_handoff(ROOT,cwd,role,new,local['alias'],local['prompt'],text,q['thread'])
        except Exception:exported=False
        return dict(ok=True,session=new,answer=text[:3400],events=counts,handoff=exported)

if __name__=='__main__':
    os.umask(0o077)
    try:result=main(json.load(sys.stdin))
    except AgyError as exc:
        result=dict(ok=False,error=str(exc),session=exc.session if str(exc)=='permission_required' else None)
    except Exception as exc:
        result=dict(ok=False,error=str(exc) if isinstance(exc,Stop) and re.fullmatch('[a-z0-9_]{1,48}',str(exc)) else type(exc).__name__)
    print(json.dumps(result),flush=True)
