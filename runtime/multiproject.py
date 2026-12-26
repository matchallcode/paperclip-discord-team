"""Pinned project policy and checkpoints for team jobs. No commands from chat."""
import hashlib,json,os,re,stat
from pathlib import Path
from execute import check,emit,SENSITIVE
from gitops import Job,source_path,save,tracked,policy
from workspace import directory

HERE=Path(__file__).resolve().parent
AUTHORS=('codex','antigravity')
REVIEWERS={'muse','claw','dot','dot2'}  # Existing plans without a roster
SUPPORTED_REVIEWERS=REVIEWERS | {'grok'}

def _suite_tags(diagnostic):
    # Never export raw failures or filenames. Keep the same labels on resume.
    return re.findall(r'\b(?:[A-Za-z]{1,24}Error|ERR_ASSERTION|TS\d{4,5}|E\d{4}|compile)\b',
                      diagnostic.partition(';')[0])[:8]


def fingerprint(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True).encode()).hexdigest()

def _profile(alias):
    with os.fdopen(os.open(HERE/'team-projects.json',os.O_RDONLY|os.O_NOFOLLOW)) as f:
        st=os.fstat(f.fileno())
        check(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077,'unsafe_profile')
        return json.load(f).get(alias)


def config(alias,cwd=None):
    try:
        p=_profile(alias)
    except FileNotFoundError:
        p=None
    if p is None:
        from project_profiles import discover
        p=discover(cwd)
        from full_suite import flutter_plan
        check(p.get('commands') and not p.get('repo') and (not p.get('native') or (
              p.get('stack')=='Flutter' and flutter_plan(p['commands'],p['native']))),'missing_suite')
    commands,native=p['commands'],p.get('native',[])
    check(isinstance(commands,list) and commands and isinstance(native,list),'missing_suite')
    for cmd in commands+native:
        check(isinstance(cmd,list) and cmd and all(isinstance(arg,str) and re.fullmatch(r'[\w./:=+-]+',arg)
              and not arg.startswith('/') and '..' not in arg.split('/') for arg in cmd)
              and not SENSITIVE.search(' '.join(cmd)),'unsafe_command')
    return dict(commands=commands,native=native,repo=p.get('repo') or alias,github=bool(p.get('repo')))

def project(q,root):
    import local_snapshot
    if q['op']=='inventory':
        from project_profiles import inventory
        return dict(ok=True, inventory=inventory())
    cwd=directory(q)
    if q['op'] in ('qwen-prepare','qwen-finish'):
        from qwen_worktree import execute
        return execute(q,root,cwd)
    if q['op'] in ('review-pin','review-local'):
        from team_pr import inspect_pr
        return inspect_pr(q,cwd)
    if q['op']=='grok-permission':
        from github_context import _origin
        profile=_profile(q['alias'])
        check(profile and profile.get('grokReview') is True and
              _origin(cwd)==profile.get('repo') and directory(q)==cwd,'grok_pr_disabled')
        return dict(ok=True,scope=fingerprint(profile))
    if q['op']=='grok-pr':
        from grok_context import review
        profile=_profile(q['alias'])
        result=review(q,cwd,profile)
        check(directory(q)==cwd and _profile(q['alias'])==profile,'grok_pr_scope_changed')
        return dict(result,scope=fingerprint(profile))
    if q['op']=='parallel-read':
        # Read the owner's committed local state, even when the configured
        # delivery branch is ahead. Never stage local changes or contact GitHub.
        from exploration import explore
        base=local_snapshot.inspect(cwd)['baseSha']
        if 'find' in q:
            # Never let a discussion request source rows or inject Git options.
            # Reuse candidate lookup against bounded committed blobs, not files
            # on disk. Only matching paths and line numbers leave the reader.
            from exploration import _files,_hits,_read,_safe
            from reviewer_index import ReviewIndex
            check(q.get('baseSha')==base,'base_changed')
            needle=q['find']
            check(isinstance(needle,str) and re.fullmatch(r'[A-Za-z_]\w{1,69}',needle)
                  and _safe(needle),'invalid_symbol')
            files=_files(cwd,base)
            candidates=[p for p,(_,size) in files.items() if size<=400_000]
            matches=sorted(_hits(cwd,base,candidates,[needle]))
            blobs=dict(_read(cwd,files,matches,4_000_000))
            index=ReviewIndex(cwd,{},blobs)
            found=index.query(json.dumps(dict(find=needle)))
            locations=[[name,line] for name,line in found['matches'] if line]
            check(local_snapshot.inspect(cwd)['baseSha']==base,'base_changed')
            return dict(ok=True,baseSha=base,locations=locations)
        hints=explore(cwd,base,q['brief'])
        return dict(ok=True,baseSha=base,outline=hints['outline'])
    copy_id=None
    if not (cwd/'.git').exists() or (cwd/'Cargo.toml').is_file():
        from detached_project import eligible,snapshot
        if eligible(cwd):
            try:
                check(_profile(q['alias']) is None,'requires_git')
            except FileNotFoundError:
                pass
            root.mkdir(mode=0o700,exist_ok=True)
            cwd=snapshot(cwd,root,q['alias'])
            copy_id=cwd.name
    if q['op']!='inspect':
        check(q.get('copyId')==copy_id,'project_changed')
    if q['op']=='inspect' and q.get('brief') and not q.get('paths'):
        from project_profiles import planning
        plan=planning(cwd,q['alias'])
        if plan is not None:
            return dict(ok=True,planning=True,**plan)
    conf=config(q['alias'],cwd)
    local=local_snapshot.inspect(cwd)
    if q['op']=='inspect':
        result=dict(ok=True,visibility='local',**local,**conf)
        if copy_id:
            result['copyId']=copy_id
        if conf['github']:
            from repoexec import main
            remote=main(dict(repo=conf['repo'],op='inspect'))
            check(remote['baseSha']==local['baseSha'],'local_head_differs')
            result.update(remote)
        if q.get('brief') and not q.get('paths'):
            from exploration import explore
            result['outline']=explore(cwd,local['baseSha'],q['brief'])['outline']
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
    if copy_id:
        from detached_project import editable
        check(all(editable(cwd,n) for n in names),'detached_scope')
    check(len(set(f.lower() for f in names))==len(names),'overlapping_files')
    reviewers=set(q.get('reviewers',REVIEWERS))
    check(reviewers and reviewers <= SUPPORTED_REVIEWERS and set(q['criteria'])==reviewers,'criteria')
    key=fingerprint({k:v for k,v in q.items() if k not in ('op','candidate','decisions','nativeApproved','delivery','feedback')})
    folder=root/'.authors'/session
    for directory_path in (folder.parent,folder):
        directory_path.mkdir(exist_ok=True,mode=0o700)
        st=directory_path.lstat()
        check(stat.S_ISDIR(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077,'unsafe_checkpoint')
    # Persist the starting manifest before invoking either CLI. A resumed
    # author may only finish a previously reviewed partial integration.
    if not record.exists():
        check(q['op']=='modules','no_review')
        check(not tree.exists(),'orphan_workspace_replan')
        local_snapshot.check_scope(cwd,q['baseSha'],names)
        if conf['github']:
            job=Job(dict(meta,action='prepare',root=str(root)))
            check(job.public==(q['visibility']=='public'),'visibility_changed')
            job.prepare_local(cwd)
        else:
            local_snapshot.prepare(cwd,tree,q['baseSha'])
        save(folder/'base.json',tracked(tree))
        save(record,dict(key=key,building=True,round=0,failures=[]))
    check(record.is_file() and not record.is_symlink() and not tree.is_symlink(),'no_review')
    state=json.loads(record.read_text())
    check(state['key']==key,'snapshot_changed')
    op=q['op']
    if op=='repair' and q.get('feedback') is not None and state.get('previous')!=q.get('candidate'):
        from gitops import public_text
        data=q['feedback']
        check(type(data)==dict and q.get('candidate')==state.get('tree') and state['round']<2,'repair_denied')
        if set(data)=={'vetoes'}:
            votes=data['vetoes']
            check(type(votes)==dict and votes and set(votes)<=reviewers and
                  all(type(v)==str and re.match(r'^FIX\b',v,re.I) and len(v)<=500 for v in votes.values()),'bad_veto')
        else:
            published=state.get('published',{})
            check(set(data)=={'head','summary'} and data['head'] and data['head']==published.get('head')
                  and published.get('digest')==q['candidate'] and type(data['summary'])==str
                  and 0<len(data['summary'])<=3000,'stale_ci')
        diagnostic=public_text(json.dumps(data,ensure_ascii=False,sort_keys=True),12000)
        if state.get('building'):
            check(state.get('diagnostic')==diagnostic,'feedback_changed')
        else:
            signature=fingerprint(diagnostic)
            check(state.get('suites') and signature not in state['failures'],'repair_denied')
            check(fingerprint(tracked(tree))==state['tree'],'snapshot_changed')
            state['failures'].append(signature)
            state['diagnostic']=diagnostic
            state['building']=True
            state.pop('suites')
            state.pop('counts',None)
            save(record,state)
    if op=='repair' and state.get('previous')!=q.get('candidate'):
        check(q.get('candidate')==state.get('tree') and state.get('diagnostic') and
              not state.get('suites') and state['round']<2,'repair_denied')
        if not state.get('building'):
            check(fingerprint(tracked(tree))==state['tree'],'snapshot_changed')
            state['building']=True
            save(record,state)
    if state.get('building'):
        from multiauthor import develop
        from exploration import explore
        from team_native import sessions
        check(op==('repair' if state.get('tree') else 'modules'),'pending_authors')
        if op=='repair':
            check(q.get('candidate')==state['tree'],'wrong_candidate')
        before=json.loads((folder/'base.json').read_text())
        current=tracked(tree)
        check(all(before.get(n)==current.get(n) for n in before.keys()|current.keys() if n not in names),'snapshot_changed')
        phase=folder/'.authors'/fingerprint(state.get('diagnostic'))
        if (phase/'reviewed.json').exists():
            check((phase/'input.json').is_file(),'snapshot_changed')
        else:
            check(fingerprint(current)==state['tree'] if op=='repair' else current==before,'snapshot_changed')
        context=folder/'context.json'
        if not context.exists():
            save(context,explore(cwd,q['baseSha'],q['proposal'])['context'])
        info=develop(tree,paths,q['proposal'],q['models'],q['criteria'],folder=folder,
                     context=json.loads(context.read_text()),repair=state.get('diagnostic'))
        after=tracked(tree)
        check({f for f in before.keys()|after.keys() if before.get(f)!=after.get(f)}==set(names),'scope_changed')
        check(info['hashes']=={n:after[n][0] for n in names},'hash_changed')
        check(set(info['reviews'])==set(AUTHORS) and all(s.startswith('PASS ') for s in info['reviews'].values()),'review')
        if op=='repair':
            check(fingerprint(after)!=state['tree'],'unchanged_repair')
            state['round']+=1
            state['previous']=state['tree']
            state.pop('diagnostic')
            state.pop('failedSuite',None)
        state.update(building=False,tree=fingerprint(after),hashes=info['hashes'],
                     reviews=info['reviews'],sessions=sessions(folder))
        save(record,state)
    check(state['tree']==fingerprint(tracked(tree)),'snapshot_changed')
    digest=state['tree']
    if op in ('modules','repair'):
        return dict(ok=True,digest=digest,hashes=state['hashes'],reviews=state['reviews'],
                    sessions=state.get('sessions',{}))
    check(q['candidate']==digest,'wrong_candidate')
    if op in ('suite','evidence','supplement'):
        from full_suite import verify,SuiteFailure
        if op in ('evidence','supplement'):
            # An evidence refresh can never start (or repeat) a test command.
            check(state.get('suites'),'suite_required')
        else:
            check(not conf['native'] or q.get('nativeApproved') is True,'native_denied')
        def receipt():
            from review_evidence import build
            # The original approval binds the sharing setting. Recheck remote
            # identity and visibility even when replaying a saved suite result.
            share=(conf['github'] and q.get('visibility')=='public' and
                   q.get('reviewEvidence')=='public-diff-v1' and 'claw' in reviewers)
            if share:
                live=Job(dict(meta,action='prepare',root=str(root)))
                check(live.public and all(live.identity[k]==meta.get(k)
                      for k in ('repoId','base','baseSha')),'visibility_changed')
            before=json.loads((folder/'base.json').read_text())
            extra={}
            if op=='supplement':
                from focused_suite import verify as focused
                check(share and len(names)<=4 and all(n not in before for n in names),'supplement_scope')
                tests=[n for n in names if n.endswith('.test.ts') or n.startswith('runtime/test_')]
                results=focused(tree,tests,repo=q['repo'],visibility=q['visibility'])
                check(fingerprint(tracked(tree))==digest and all(x['passed'] and not x['failed']
                      and not x['skipped'] for x in results),'focused_failed')
                extra=dict(expanded=True)
            evidence=build(cwd,tree,q['baseSha'],before,state,reviewers,share,**extra)
            if extra:
                evidence['focused']=results
            return dict(ok=True,suites=state['suites'],digest=digest,
                        counts=state.get('counts',[]),evidence=evidence)
        if state.get('suites'):
            return receipt()
        if state.get('failedSuite') and state.get('diagnostic'):
            # Crash between writing the private failure and reporting the next
            # action. Do not rerun a failed command or exhaust its retry budget.
            return dict(ok=False,error=state['failedSuite'],digest=digest,repairable=True,
                        tags=_suite_tags(state['diagnostic']))
        try:
            result=verify(tree,conf['commands'],native=conf['native'],changed=names)
        except SuiteFailure as exc:
            check(fingerprint(tracked(tree))==digest,'snapshot_changed')
            signature=fingerprint(exc.diagnostic)
            retry=exc.repairable and state.get('round',0)<2 and signature not in state.get('failures',[])
            if retry:
                state['failedSuite']=str(exc)
                state['diagnostic']=exc.diagnostic
                state['failures'].append(signature)
                save(record,state)
            return dict(ok=False,error=str(exc),digest=digest,repairable=retry,
                        tags=_suite_tags(exc.diagnostic))
        check(result['ok'] and result['suites']==len(conf['commands']+conf['native']) and fingerprint(tracked(tree))==digest,'suite_failed')
        state['suites']=result['suites']
        state['counts']=result.get('counts',[])
        state.pop('diagnostic',None)
        save(record,state)
        return receipt()
    check(state.get('suites') and set(q['decisions'])==reviewers and all(x=='PASS' for x in q['decisions'].values()),'review_incomplete')
    if q['op']=='deliver':
        if not conf['github']:
            return dict(ok=True,**local_snapshot.deliver(cwd,tree,q['baseSha'],session,paths,state['hashes']))
        from repoexec import publish
        _,_,required,workflow=policy(q['repo'])
        snapshot=json.loads((root/'.gitops'/session/'snapshot.json').read_text())
        request=dict(meta,branch=snapshot['identity']['branch'],files=[dict(role=r,paths=paths[r]) for r in AUTHORS],
            hashes=state['hashes'],title='feat: integrate parallel project modules and regression tests',
            body='Parallel module development and cross-review by Codex and Antigravity. '+str(len(reviewers))+' independent acceptance reviews passed. Full project checks passed: '+str(state['suites'])+'.\n\nFiles:\n'+'\n'.join('- '+n for n in names))
        if state.get('published'):
            if state['published']['digest']==digest:
                return state['published']
            request['previousDelivery']=state['published']
        result=publish(dict(request=request,tests=state['suites'],reviews=state['reviews'],digest=digest),required,workflow)
        if result['ok']:
            result['ciSummary']='合并前再次核对 GitHub CI。'
            state['published']=result
            save(record,state)
        return result
    check(q['op']=='integrate' and conf['github'],'operation')
    from repoexec import git
    result=state['published']
    check(result==q['delivery'] and result['digest']==digest,'publication_changed')
    if 'commits' in result:
        meta['commits']=result['commits']
    merged=git('merge',dict(meta,**{k:result[k] for k in ('branch','head','number','hashes','url')}))
    if merged.get('ok') and merged.get('merged'):
        merged['follow']=local_snapshot.follow(cwd,q['base'],q['baseSha'],merged['mergeSha'],q['repo'])
    return merged
