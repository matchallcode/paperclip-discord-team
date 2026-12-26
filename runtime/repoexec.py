"""Trusted supervisor. No GitHub credentials or command strings in author requests."""
import sys, json, hashlib, subprocess, os, re, time
from pathlib import Path
from execute import Stop,check
from gitops import policy,save,ci_matches,Refused
HERE=Path(__file__).resolve().parent
ROOT=HERE/'projects'
def git(op,data):
    p=subprocess.run([sys.executable,'-B',str(HERE/'gitops.py')],input=json.dumps(dict(data,action=op,root=str(ROOT))),capture_output=True,text=True,timeout=300)
    out=json.loads(p.stdout)
    if p.returncode or out.get('ok') is not True:
        raise Stop(op+'_'+re.sub('[^a-zA-Z0-9_]','',str(out.get('error','failed')))[:60])
    return out
def gh(api):
    p=subprocess.run(['/opt/homebrew/bin/gh','api',api],capture_output=True,text=True,timeout=30)
    check(p.returncode==0,'github_unavailable')
    return json.loads(p.stdout)
def digest(p,s,t):
    a,b=(Path(p,s).read_bytes(),Path(p,t).read_bytes())
    return hashlib.sha256(a+b'\0'+b).hexdigest(),{x:hashlib.sha256(v).hexdigest() for x,v in [(s,a),(t,b)]}
def public_source(q,record,meta):
    """Bind the bytes returned to an open, already published two-file PR."""
    from duo import locations,safe,digest_of
    from gitops import Job
    s,t=q['source'],q['test']
    check(q.get('visibility')=='public' and s.endswith('.mjs') and t.endswith('.mjs'),'public_esm_only')
    tree=ROOT/q['session']
    checkpoint=record.with_name('publish.json')
    check(not any(x.is_symlink() for x in (ROOT,tree,record.parent.parent,record.parent,record,checkpoint))
          and record.is_file() and checkpoint.is_file(),'missing_publication')
    review=json.loads(record.read_text())
    publication=json.loads(checkpoint.read_text())
    request=review['request']
    check(all(request[k]==v for k,v in meta.items()) and request['branch']==q['branch']
          and [f['paths'] for f in request['files']]==[[s],[t]]
          and publication['stage']=='published' and publication['number']==q['number']
          and publication['commits'][-1]['sha']==q['head']
          and publication['request']['files']==request['files'],'publication_changed')
    src,suite=(f.read_bytes() for f in locations(tree,s,t))
    hashes={k:hashlib.sha256(v).hexdigest() for k,v in [(s,src),(t,suite)]}
    check(hashes==request['hashes']==publication['request']['hashes']==q['hashes']
          and digest_of(src,suite)==review['digest']==q['digest'],'changed_files')
    check(0<len(src)<=9000 and safe(src.decode('utf8')),'unsafe_evidence')
    job=Job(dict(q,action='evidence'))
    check(job.public and job.identity==publication['request']['identity'],'public_candidate_required')
    job.candidate()
    return src

def acceptance(q,src):
    from duo import checked_run
    import math
    def scalar(value):
        if type(value) is str:
            return len(value)<=1024
        if type(value) in (float,int):
            return abs(value)<=2**53-1 and math.isfinite(value)
        return value is None or type(value) is bool
    roles=('muse','claw','dot','dot2')
    cases,name=q['cases'],q['exportName']
    check(isinstance(name,str) and re.fullmatch(r'[a-zA-Z_$][a-zA-Z0-9_$]{0,79}',name),'invalid_export')
    check(isinstance(cases,dict) and set(cases)==set(roles),'missing_cases')
    # Only fixed imports and JSON literals. Never accept agent-supplied test code.
    lines=["import { test } from 'node:test'", "import { strictEqual } from 'node:assert/strict'",
           "import * as subject from "+json.dumps('./'+q['source'])]
    for role in roles:
        case=cases[role]
        check(isinstance(case,dict) and set(case)=={'args','expected'} and isinstance(case['args'],list)
              and len(case['args'])<=16 and all(scalar(v) for v in case['args'])
              and scalar(case['expected']),'invalid_case')
        lines.append("test('%s', async () => strictEqual(await subject[%s](...%s), %s))" %
                     (role,json.dumps(name),json.dumps(case['args']),json.dumps(case['expected'])))
    result=checked_run(q['source'],'.acceptance.test.mjs',src,'\n'.join(lines).encode())
    check(result['ok'] and result['tests']==len(roles),'acceptance_failed')
    return dict(ok=True,tests=result['tests'])

def main(q):
    if q.get('multi'):
        from multiproject import project
        return project(q,ROOT)
    repo=q['repo']
    owner,owner_id,required,workflow=policy(repo)
    if q['op']=='inspect':
        info=gh('repos/'+repo)
        check(info['full_name']==repo and not info['archived'] and info['permissions']['push'] and info['owner']['id']==owner_id,'repo')
        base=info['default_branch']
        check(re.fullmatch('[a-zA-Z0-9._/-]+',base),'base')
        sha=gh('repos/'+repo+'/git/ref/heads/'+base)['object']['sha']
        return dict(ok=True,repoId=info['id'],base=base,baseSha=sha,visibility=info['visibility'])
    from duo import develop,verify
    sid=q['session']
    check(re.fullmatch('[0-9]{17,20}',sid),'session')
    s,t=q['source'],q['test']
    meta={k:q[k] for k in ['repo','session','base','baseSha','repoId']}
    record=ROOT/'.gitops'/sid/'reviewed.json'
    if q['op'] in ('evidence','cases'):
        src=public_source(q,record,meta)
        return dict(ok=True,sourceText=src.decode('utf8')) if q['op']=='evidence' else acceptance(q,src)
    if q['op'] in ('build','resume'):
        # Only resume an already reviewed, frozen task. No model is called on this path.
        frozen={k:q.get(k) for k in ('repo','session','base','baseSha','repoId','source','test',
                                      'proposal','developer','tester','models')}
        preflight=q.get('preflight')
        if preflight:
            check(isinstance(preflight,dict) and set(preflight)=={'exportName','cases'}
                  and s.endswith('.mjs') and t.endswith('.mjs'),'invalid_preflight')
            frozen['preflight']=preflight
        fingerprint=hashlib.sha256(json.dumps(frozen,sort_keys=True).encode()).hexdigest()
        if q['op']=='resume' or record.is_file():
            check(record.is_file() and not record.is_symlink(),'no_reviewed_publication')
            state=json.loads(record.read_text())
            check(state['approval']==fingerprint,'approval_changed')
            check(digest(ROOT/sid,s,t)[0]==state['digest'],'changed_files')
            return publish_reviewed(state,required,workflow,preflight,s,t)

        ROOT.mkdir(mode=0o700,exist_ok=True)
        prep=git('prepare',meta)
        for k in ['base','baseSha','repoId']:
            check(str(prep[k])==str(meta[k]),'changed_'+k)
        path=prep['path']
        check(Path(path).resolve()==ROOT/sid,'path')
        dev,qa=q['developer'],q['tester']
        check({dev,qa}=={'codex','antigravity'},'roles')
        result=develop(path,q['proposal'],dev,qa,s,t,q.get('models'))
        check(result['ok'] and result['tests']>0 and all(result['reviews'][r].startswith('PASS') for r in [dev,qa]),'review')
        pair,hashes=digest(path,s,t)
        check(pair==result['digest'],'changed_files')
        title='feat: implement and test '+s
        body=('## Changes\n- '+dev+' implemented `'+s+'`.\n- '+qa+' wrote `'+t+'`.\n\n## Verification\n'
              'Both agents cross-reviewed the implementation and tests. '+str(result['tests'])+' tests passed in isolated runs. This covers only the file pair. See Actions for project CI.\n\n'
              'Reproduce with `'+('python3 -m unittest '+t if t.endswith('.py') else 'node --test '+t)+'`.\n\n'
              'File pair SHA-256: `'+pair+'`. Merge requires separate human confirmation.')
        request=dict(meta,branch=prep['branch'],files=[dict(role=dev,paths=[s]),dict(role=qa,paths=[t])],
                     hashes=hashes,title=title,body=body)
        state=dict(approval=fingerprint,request=request,tests=result['tests'],reviews=result['reviews'],digest=pair)
        save(record,state)
        return publish_reviewed(state,required,workflow,preflight,s,t)
    check(q['op']=='merge','action')
    for k in ['branch','head','number']:meta[k]=q[k]
    deadline=time.monotonic()+120
    while True:
        try:
            git('check',meta)
            break
        except Stop as e:
            if not is_ci(str(e)) or time.monotonic()>=deadline:
                raise
            time.sleep(10)
    path=str(ROOT/sid)
    check(digest(path,s,t)[0]==q['digest'],'changed_files')
    result=verify(path,s,t)
    check(result['ok'] and result['digest']==q['digest'] and result['tests']==q['tests'],'retest')
    return git('merge',meta)
def is_ci(error):
    return error in {prefix+'_'+code for prefix in ('check','merge') for code in
            ('pr_not_clean','checks_unfinished_or_failed','statuses_unfinished_or_failed',
             'actions_unfinished_or_failed','project_ci_required')}

def publish_reviewed(state,required,workflow,preflight,s,t):
    if preflight:
        from duo import locations,digest_of
        request=state['request']
        tree=ROOT/request['session']
        src,suite=(f.read_bytes() for f in locations(tree,s,t))
        check(digest_of(src,suite)==state['digest'] and
              all(hashlib.sha256(data).hexdigest()==request['hashes'][name]
                  for name,data in ((s,src),(t,suite))),'changed_files')
        result=acceptance(dict(preflight,source=s),src)
        check(result['ok'] and result['tests']==4,'acceptance_failed')
    published=publish(state,required,workflow)
    if preflight and published['ok']:
        published['preflightTests']=result['tests']
    return published

def publish(state,required,workflow):
    request=state['request']
    try:
        pr=git('publish',request)
    except (Stop,subprocess.TimeoutExpired,ValueError,OSError) as exc:
        error=str(exc) if isinstance(exc,Stop) else 'publication_unknown'
        return dict(ok=False,resumable=True,error=error)
    label='项目 CI（合并前必需）' if required else '项目 CI'
    status='无法查询'
    try:
        runs=gh('repos/'+request['repo']+'/actions/runs?head_sha='+pr['head']+'&per_page=100')['workflow_runs']
        applicable=[r for r in runs if r.get('event') in ('push','pull_request') and
                    r.get('head_sha')==pr['head'] and (not workflow or r.get('path')==workflow)]
        if not applicable:
            status='暂未发现对应运行'
        elif any(r['status']!='completed' for r in applicable):
            status='执行中'
        elif all(ci_matches(r,pr['head'],workflow) for r in applicable):
            status='通过'
        else:
            status='未通过或已跳过'
    except (Stop,subprocess.TimeoutExpired,OSError,ValueError,TypeError,KeyError):
        pass
    return dict(ok=True,branch=request['branch'],number=pr['number'],url=pr['url'],head=pr['head'],
                **({'commits':pr['commits']} if 'commits' in pr else {}),
                tests=state['tests'],reviews=state['reviews'],digest=state['digest'],hashes=request['hashes'],
                ciSummary='以上为文件级隔离测试。'+label+' · '+status+'。合并前将再次核验。')

if __name__=='__main__':
    os.umask(0o077)
    try:
        request=json.loads(sys.stdin.readline()) if sys.argv[1:] == ['--review-stream'] else json.load(sys.stdin)
        if request.get('multi'):
            from workspace import watch_parent
            watch_parent()
        out=main(request)
    except (Stop,Refused) as e:out=dict(ok=False,ciRetry=is_ci(str(e)),error=str(e) if re.fullmatch('[a-zA-Z0-9_]{1,90}',str(e)) else 'blocked')
    except Exception as e:out=dict(ok=False,error=type(e).__name__+'_'+str(__import__('traceback').extract_tb(e.__traceback__)[-1].lineno))
    print(json.dumps(out,ensure_ascii=False),flush=True)
