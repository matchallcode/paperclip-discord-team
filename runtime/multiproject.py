"""Pinned project policy and checkpoints for team jobs. No commands from chat."""
import hashlib,json,os,re,stat
from pathlib import Path
from execute import check,emit,SENSITIVE
from gitops import Job,source_path,save,tracked,policy
from workspace import directory

HERE=Path(__file__).resolve().parent
AUTHORS=('codex','antigravity')
REVIEWERS={'muse','claw','dot','dot2'}

def fingerprint(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True).encode()).hexdigest()

def config(alias):
    with os.fdopen(os.open(HERE/'team-projects.json',os.O_RDONLY|os.O_NOFOLLOW)) as f:
        st=os.fstat(f.fileno())
        check(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077,'unsafe_profile')
        p=json.load(f)[alias]
    commands,native=p['commands'],p.get('native',[])
    check(isinstance(commands,list) and commands and isinstance(native,list),'missing_suite')
    for cmd in commands+native:
        check(isinstance(cmd,list) and cmd and all(isinstance(arg,str) and re.fullmatch(r'[\w./:=+-]+',arg)
              and not arg.startswith('/') and '..' not in arg for arg in cmd)
              and not SENSITIVE.search(' '.join(cmd)),'unsafe_command')
    return dict(commands=commands,native=native,repo=p.get('repo') or alias,github=bool(p.get('repo')))

def project(q,root):
    import local_snapshot
    cwd=directory(q)
    conf=config(q['alias'])
    local=local_snapshot.inspect(cwd)
    if q['op']=='inspect':
        result=dict(ok=True,visibility='local',**local,**conf)
        if conf['github']:
            from repoexec import main
            remote=main(dict(repo=conf['repo'],op='inspect'))
            check(remote['baseSha']==local['baseSha'],'local_head_differs')
            result.update(remote)
        return result
    check(all(q[k]==v for k,v in conf.items()) and local['baseSha']==q['baseSha'],'project_changed')
    session=q['session']
    check(re.fullmatch('[0-9]{17,20}',session),'session')
    root.mkdir(mode=0o700,exist_ok=True)
    check(not root.is_symlink(),'unsafe_root')
    tree=root/session
    record=root/('.team-'+session+'.json')
    meta={k:q[k] for k in ('repo','session','base','baseSha','repoId') if k in q}
    if conf['github']:
        policy(q['repo'])
    paths=q['paths']
    check(set(paths)==set(AUTHORS) and all(isinstance(x,list) and x for x in paths.values()),'assignment')
    names=[source_path(f) for files in paths.values() for f in files]
    check(len(set(f.lower() for f in names))==len(names),'overlapping_files')
    check(set(q['criteria'])==REVIEWERS,'criteria')
    key=fingerprint({k:v for k,v in q.items() if k not in ('op','candidate','decisions','nativeApproved','delivery')})
    if q['op']=='modules' and not record.exists():
        from multiauthor import develop
        if conf['github']:
            job=Job(dict(meta,action='prepare',root=str(root)))
            check(job.public==(q['visibility']=='public'),'visibility_changed')
            job.prepare_local(cwd)
        else:
            local_snapshot.prepare(cwd,tree,q['baseSha'])
        before=tracked(tree)
        info=develop(tree,paths,q['proposal'],q['models'],q['criteria'])
        after=tracked(tree)
        check({f for f in before.keys()|after.keys() if before.get(f)!=after.get(f)}==set(names),'scope_changed')
        check(info['hashes']=={n:after[n][0] for n in names},'hash_changed')
        check(set(info['reviews'])==set(AUTHORS) and all(s.startswith('PASS') for s in info['reviews'].values()),'review')
        state=dict(key=key,tree=fingerprint(after),hashes=info['hashes'],reviews=info['reviews'])
        save(record,state)
    check(record.is_file() and not record.is_symlink() and not tree.is_symlink(),'no_review')
    state=json.loads(record.read_text())
    check(state['key']==key and state['tree']==fingerprint(tracked(tree)),'snapshot_changed')
    digest=state['tree']
    if q['op']=='modules':
        return dict(ok=True,digest=digest,hashes=state['hashes'],reviews=state['reviews'])
    check(q['candidate']==digest,'wrong_candidate')
    if q['op']=='suite':
        from full_suite import verify
        check(not conf['native'] or q.get('nativeApproved') is True,'native_denied')
        result=verify(tree,conf['commands'],native=conf['native'])
        check(result['ok'] and result['suites']==len(conf['commands']+conf['native']) and fingerprint(tracked(tree))==digest,'suite_failed')
        state['suites']=result['suites']
        save(record,state)
        return dict(ok=True,suites=state['suites'],digest=digest,counts=result.get('counts',[]))
    check(state.get('suites') and set(q['decisions'])==REVIEWERS and all(x=='PASS' for x in q['decisions'].values()),'review_incomplete')
    if q['op']=='deliver':
        if not conf['github']:
            return dict(ok=True,**local_snapshot.deliver(cwd,tree,q['baseSha'],session,paths,state['hashes']))
        from repoexec import publish
        _,_,required,workflow=policy(q['repo'])
        snapshot=json.loads((root/'.gitops'/session/'snapshot.json').read_text())
        request=dict(meta,branch=snapshot['identity']['branch'],files=[dict(role=r,paths=paths[r]) for r in AUTHORS],
            hashes=state['hashes'],title='feat: integrate parallel project modules and regression tests',
            body='Parallel module development and cross-review by Codex and Antigravity. Four independent acceptance reviews passed. Full project checks passed: '+str(state['suites'])+'.\n\nFiles:\n'+'\n'.join('- '+n for n in names))
        result=publish(dict(request=request,tests=state['suites'],reviews=state['reviews'],digest=digest),required,workflow)
        if result['ok']:
            result['ciSummary']='合并前再次核对 GitHub CI。'
            state['published']=result
            save(record,state)
        return result
    check(q['op']=='integrate' and conf['github'],'operation')
    from repoexec import git
    result=state['published']
    check(result==q['delivery'],'publication_changed')
    return git('merge',dict(meta,**{k:result[k] for k in ('branch','head','number','hashes','url')}))
