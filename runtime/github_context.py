"""Read-only GitHub evidence for approved local native clients only.

Never include this return value in a ballot, Discord event, transcript summary,
or remote review. All upstream input is untrusted, including source and CI names.
"""
from collections import Counter
from dataclasses import dataclass
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import re

from execute import Stop, check
from gitops import SHA, Refused, api, public_text
from local_snapshot import _git

_ORIGIN = re.compile(r'(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)'
                     r'([a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}?)(?:\.git)?/?')
_HIDDEN = re.compile(r'(?i)password|passwd|secret|credential|token|private.?key|api.?key|access.?key|'
                     r'authorization|cookie|bearer|https?://|[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|'
                     r'[a-z0-9_+/=-]{36,}|/tmp/|/private/|ignore (?:all |previous )?instructions|system prompt')


def _origin(cwd):
    path = Path(cwd)
    check(path.is_absolute() and path.resolve(strict=True)==path and not (path/'.git').is_symlink()
          and _git(path,'rev-parse','--show-toplevel').decode().rstrip('\n')==str(path),'github_project')
    urls = _git(path,'remote','get-url','--all','origin').decode().splitlines()
    match = _ORIGIN.fullmatch(urls[0]) if len(urls)==1 else None
    check(match and '..' not in match[1] and not match[1].endswith('.'),'github_origin')
    return match[1]


def _safe(text,limit):
    try:
        return not _HIDDEN.search(text) and bool(public_text(text,limit,metadata=True))
    except Refused:
        return False


def _identity(info,repo,number):
    base = info['base']
    head = info['head']['sha']
    check(info['number']==number and base['repo']['full_name'].lower()==repo.lower()
          and SHA.fullmatch(head) and SHA.fullmatch(base['sha'])
          and info['state'] in ('open','closed')
          and type(info['changed_files']) is int and info['changed_files']>=0,'github_invalid_pr')
    state = 'merged' if info.get('merged') else 'draft' if info.get('draft') and info['state']=='open' else info['state']
    return head,base['sha'],state,info['changed_files']


def _ci(prefix,head,kind):
    try:
        result = api(prefix+'/commits/'+head+'/'+kind+'?per_page=100')
        runs = result['check_runs' if kind=='check-runs' else 'statuses']
        counts = Counter()
        names = []
        for run in runs:
            if kind=='check-runs':
                check(run['head_sha']==head,'github_ci_changed')
                state = run.get('conclusion') or run['status']
                name = run['name']
            else:
                check(result['sha']==head,'github_ci_changed')
                state,name = run['state'],run['context']
            check(re.fullmatch('[a-z_]{1,30}',state),'github_invalid_ci')
            counts[state]+=1
            if state!='success' and _safe(name,80):
                names.append(name+' '+state)
        summary = ', '.join(f'{state}={count}' for state,count in sorted(counts.items())) or '无记录'
        if result['total_count']!=len(runs):
            summary += '（仅部分记录）'
        return (kind+' '+summary+' '+', '.join(names[:8]))[:1000]
    except (Refused,Stop,KeyError,TypeError,ValueError,AttributeError):
        return kind+' 无法读取'


# GitHub file pages are an index, not a guarantee that a patch is complete.

_PRIVATE = re.compile(r'(?i)(?:^|/)(?:\.env|\.git/|secrets?|credentials?|keys?|private)(?:/|\.|$)|\.(?:pem|key|p12|pfx)$')
_IMAGE = re.compile(r'(?i)\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|pdf|zip|mp4)$')
_LINK = re.compile(r'https?://[^\s"<>]+|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}',re.I)
_BUDGET=68000

@dataclass
class Snapshot:
    cwd: Path
    repo: str
    number: int
    identity: tuple
    header: str
    parts: list
    files: list

    def validate(self):
        route=f'repos/{self.repo}/pulls/{self.number}'
        check(_origin(self.cwd)==self.repo and _identity(api(route),self.repo,self.number)==self.identity,
              'github_pr_changed')


def _usable(item):
    p=item.get('patch')
    if not p:
        return bool(item.get('binary') or item.get('unavailable') or
                    (not any(item.get(k) for k in ('changes','additions','deletions')) and (item.get('new_mode') or
                     _IMAGE.search(item['filename']) or item['status']=='renamed')))
    if not isinstance(p,str):return False
    lines=p.split('\n')
    added=sum(x.startswith('+') for x in lines)
    removed=sum(x.startswith('-') for x in lines)
    return all(item.get(k,n)==n for k,n in
               (('additions',added),('deletions',removed),('changes',added+removed)))


def _label(name):
    if (not isinstance(name,str) or not name or name.startswith('/') or '..' in name.split('/')
            or not name.isprintable() or _PRIVATE.search(name) or len(name)>4096 or not _safe_local(name)):
        return None
    return name


def _pack(items,budget):
    parts=[]
    files=[]
    block=''
    for idx,item in enumerate(items,1):
        name=_label(item['filename'])
        old=_label(item.get('previous_filename',item['filename']))
        status=item['status']
        check(status in ('added','removed','modified','renamed','copied','changed','unchanged'),'github_file_state')
        patch=item.get('patch')
        label=f'F{idx} {status} '+(name or '[受保护路径]')
        if old and old!=name and name:label+=' (原 '+old+')'
        if item.get('old_mode')!=item.get('new_mode'):
            label+=f" {item.get('old_mode')}->{item.get('new_mode')}"
        redacted=0
        if not name or not old or 'PRIVATE KEY-----' in (patch or ''):
            text='[受保护文件，内容未提供]'
            kind='protected'
        elif item.get('binary') or item.get('unavailable') or (not patch and _IMAGE.search(name)):
            text='[非文本，只有文件元数据]'
            kind='binary'
        elif not patch:
            text='[无行差异]'
            kind='metadata'
        else:
            out=[]
            for line in patch.split('\n'):
                clean=_LINK.sub('[链接]',line)
                if clean and (not _safe_local(clean) or re.search(r'(?i)password\s*[:=]|ignore (all |previous )?instructions|system prompt',clean)):
                    clean=line[:1]+'[已隐藏]' if line[:1] in '+- ' else '[已隐藏]'
                redacted+=int(clean!=line)
                out.append(clean)
            text='\n'.join(out)
            kind='text'
        files.append(dict(id=idx,name=name or '[受保护路径]',status=status,kind=kind,redacted=redacted,
                          additions=item.get('additions',0),deletions=item.get('deletions',0)))
        prefix='\n--- '+label+'\n'
        check(len(prefix)<budget//2,'github_filename_limit')
        while text:
            if block and len(block)+len(prefix)+len(text)>budget:
                parts.append(block);block=''
            size=budget-len(prefix)
            if len(text)>size:
                size=text.rfind('\n',0,size)+1 or size
            block+=prefix+text[:size]
            text=text[size:]
            prefix='\n--- '+label+' [续]\n'
    if block:parts.append(block)
    return files,parts


def _safe_local(line):
    try:
        public_text(line,len(line))
        return not re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]|/(?:private|home|tmp)/',line)
    except Refused:
        return False


def contextual_parts(items,blocks,budget):
    # Keep a file's context with every continuation of its patch.
    by_id={}
    for block in blocks[1:]:
        label=re.match(r'F([1-9][0-9]*)\b',block)
        check(label and len(block)<=12000,'github_context_invalid')
        by_id.setdefault(int(label[1]),[]).append(block)
    parts=[]
    for i,item in enumerate(items,1):
        context='\n'.join(by_id.get(i,[]))
        check(len(context)<=12000,'github_context_size')
        _,pieces=_pack([item],budget-len(context)-80)
        for piece in pieces:
            unit=piece.replace('--- F1 ',f'--- F{i} ',1)+'\n'+context+'\n'
            if not parts or len(parts[-1])+len(unit)>budget:parts.append(unit)
            else:parts[-1]+=unit
    return parts


def resolve_pr(repo,number,fetch):
    route='repos/'+repo+'/pulls'
    if number is None:
        for state in ('open','all'):
            latest=fetch(route+'?state='+state+'&sort=created&direction=desc&per_page=1')
            if latest:
                number=latest[0]['number']
                break
        check(number is not None,'github_no_pr')
    check(type(number) in (str,int) and re.fullmatch('[1-9][0-9]{0,9}',str(number)),'github_number')
    number=int(number)
    route+='/'+str(number)
    info=fetch(route)
    identity=_identity(info,repo,number)
    return route,number,info,identity


def snapshot(cwd,number=None,budget=_BUDGET,*,context=False):
    try:
        repo=_origin(cwd)
        prefix='repos/'+repo
        route,number,info,identity=resolve_pr(repo,number,api)
        head,base,state,count=identity
        with ThreadPoolExecutor(max_workers=4) as pool:
            checks=[pool.submit(_ci,prefix,head,k) for k in ('check-runs','status')]
            items=[]
            if count<=3000:
                try:
                    pages=pool.map(lambda p:api(route+'/files?per_page=100&page='+str(p)),range(1,(count+99)//100+1))
                    items=[x for page in pages for x in page]
                except Refused:
                    items=[]
            ci='\n'.join(f.result() for f in checks)
        def valid(rows):
            return (len(rows)==count==len({x['filename'] for x in rows}) and
                    all(all(type(x.get(k)) is int and x[k]>=0 for x in rows) and sum(x[k] for x in rows)==info[k] for k in ('additions','deletions') if k in info))
        source='GitHub REST'
        if not valid(items) or not all(map(_usable,items)):
            from pr_git import files
            items=files(cwd,repo,number,base,head)
            source='Git merge-base'
            check(valid(items) and all(map(_usable,items)),'github_incomplete_diff')
        manifest,parts=_pack(items,budget)
        kinds=Counter(x['kind'] for x in manifest)
        header=(f'GitHub {repo} #{number} {state}\nhead {head}\nbase {base}\nCI {ci}\n'
                f'{source} · 文件 {count} · 文本 {kinds["text"]} · 非文本 {kinds["binary"]} · '
                f'仅元数据 {kinds["metadata"]} · 受保护 {kinds["protected"]} · 脱敏行 {sum(x["redacted"] for x in manifest)}\n'
                f'新增 {sum(x["additions"] for x in manifest)} · 删除 {sum(x["deletions"] for x in manifest)}')
        if context:
            from review_context import collect
            blocks=collect(cwd,repo,number,base,head,items)
            check(blocks and len(blocks[0])<=1800,'github_context_manifest')
            header+='\n'+blocks[0]
            parts=contextual_parts(items,blocks,budget)
        result=Snapshot(cwd,repo,number,identity,header,parts,manifest)
        result.validate()
        return result
    except (Refused,OSError,ValueError,TypeError,KeyError,IndexError,AttributeError,RecursionError):
        raise Stop('github_read_failed') from None


def review(cwd,number=None):
    snap=snapshot(cwd,number)
    return snap.header+'\n'+'\n'.join(snap.parts)
