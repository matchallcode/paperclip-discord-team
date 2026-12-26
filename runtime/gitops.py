"""Private bridge Git adapter. Only the trusted Discord coordinator dispatches actions.
The writer never executes project hooks, tests, agent commands or checkout scripts.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import tempfile
import fcntl
import shutil
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
from urllib.parse import quote

GH = '/opt/homebrew/bin/gh'
GIT = shutil.which('git',path='/opt/homebrew/bin:/usr/bin:/bin') or '/usr/bin/git'
POLICY = Path(__file__).with_name('github-policy.json')
ENV = dict(PATH='/opt/homebrew/bin:/usr/bin:/bin',HOME=str(Path.home()),LANG='en_US.UTF-8',
           GH_HOST='github.com', GH_PROMPT_DISABLED='1', GH_NO_UPDATE_NOTIFIER='1',
           GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',GIT_TERMINAL_PROMPT='0',
           GIT_AUTHOR_NAME='Discord Team',GIT_COMMITTER_NAME='Discord Team',
           GIT_AUTHOR_EMAIL='team@example.invalid',
           GIT_COMMITTER_EMAIL='team@example.invalid')
SENSITIVE = re.compile(r'(?i)(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{18,}|[\w-]{20,}\.[\w-]{5,}\.[\w-]{20,}|/Users/|/home/|-----BEGIN [^\n]*PRIVATE KEY|(?:password|token|secret|api[_-]?key)\s*[:=]\s*["\x27]?\S{6,}|discord(?:app)?\.com/(?:api/webhooks|channels)/|gh[pousr]_[\w-]{20,}|github_pat_|AKIA[A-Z0-9]{16}|\b\d{17,20}\b|[\w.+-]+@[\w.-]+\.[\w-]+)')
SHA = re.compile(r'[a-f0-9]{40}')

class Refused(Exception):
    pass

def require(ok, reason):
    if not ok:
        raise Refused(reason)

def save(path,value):
    # Atomic checkpoints live outside the checkout, never on the published branch.
    with tempfile.NamedTemporaryFile(dir=path.parent,mode='w',delete=False) as fp:
        json.dump(value,fp)
        fp.flush()
        os.fsync(fp.fileno())
    os.replace(fp.name,path)

def policy(repo):
    require(POLICY.is_file() and not POLICY.is_symlink(),'github_policy_missing')
    config=json.loads(POLICY.read_text())
    owner=config['owner']
    allowed=config['repositories']
    required=config.get('requireActions',[])
    require(re.fullmatch(r'[a-zA-Z0-9-]{1,39}',owner) and type(config['ownerId']) is int
            and config['ownerId']>0 and isinstance(allowed,list) and isinstance(required,list)
            and all(isinstance(x,str) for x in allowed+required),'bad_policy')
    require(re.fullmatch(re.escape(owner)+r'/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}',repo) and
            '..' not in repo and (repo in allowed or allowed==['*']),'repository_not_allowed')
    workflow=config.get('workflowPaths',{}).get(repo)
    require(workflow is None or re.fullmatch(r'\.github/workflows/[a-zA-Z0-9_.-]+\.ya?ml',workflow),'bad_workflow_path')
    return owner,config['ownerId'],bool(workflow) or repo in required or '*' in required,workflow

def ci_matches(run,head,workflow):
    return (run.get('event') in ('push','pull_request') and run.get('head_sha')==head and
            run.get('status')=='completed' and run.get('conclusion')=='success' and
            (not workflow or run.get('path')==workflow))


def run(cmd, data=None, failure='command_failed', timeout=55, env=None):
    try:
        r = subprocess.run(cmd, input=data if data is not None else b'', cwd='/',env=env or ENV,
                           stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=timeout)
    except (OSError,subprocess.TimeoutExpired):
        raise Refused(failure)
    require(r.returncode==0, failure)
    return r.stdout

def api(route, body=None, method='GET', failure='github_read_failed'):
    cmd = [GH,'api','--hostname','github.com','--method',method,route]
    if body is not None:
        cmd += ['--input','-']
    data = json.dumps(body,ensure_ascii=False).encode() if body is not None else None
    return json.loads(run(cmd,data,failure))

def check_reviews(route,rows):
    # GitHub lists reviews chronologically. Only a later decisive review by
    # the same stable account can supersede its outstanding change request.
    # https://docs.github.com/en/rest/pulls/reviews#list-reviews-for-a-pull-request
    blocked=set()
    seen=set()
    page=1
    while True:
        require(isinstance(rows,list) and len(rows)<=100,'invalid_review_history')
        for row in rows:
            require(isinstance(row,dict),'invalid_review_history')
            rid,state=row.get('id'),row.get('state')
            require(type(rid) is int and rid>0 and rid not in seen,'invalid_review_history')
            seen.add(rid)
            if state in ('COMMENTED','PENDING','DISMISSED'):
                continue
            user=row.get('user')
            actor=user.get('id') if isinstance(user,dict) else None
            require(state in ('APPROVED','CHANGES_REQUESTED') and
                    type(actor) is int and actor>0,'invalid_review_history')
            if state=='APPROVED':
                blocked.discard(actor)
            else:
                blocked.add(actor)
        if len(rows)<100:
            break
        page+=1
        rows=api(route+'&page='+str(page))
    require(not blocked,'changes_requested')

def digest(b):
    return hashlib.sha256(b).hexdigest()

# Keep newly supported project manifests narrow. Arbitrary JSON, TOML, YAML
# and properties files often contain deployment credentials or local settings.
MANIFEST = re.compile(r'(?:package\.json|(?:ts|js)config(?:\.[\w-]+)?\.json|'
                      r'Cargo\.toml|pyproject\.toml|pubspec\.yaml|analysis_options\.yaml|'
                      r'pnpm-workspace\.yaml|turbo\.json|nx\.json|pom\.xml|AndroidManifest\.xml)')
CONFIG_SUFFIXES={'.json','.toml','.yml','.yaml','.xml'}
CONFIG_SECRET = re.compile(r"""(?ix)(?<![\w.-])["'][\w.-]{0,48}(?:password|token|secret|api[_-]?key|private[_-]?key|access[_-]?key)["']\s*[:=]\s*["']?[^\s"',}{]{6,}""")


def source_path(name):
    require(isinstance(name,str) and len(name)<=220 and
            re.fullmatch(r'(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:[cm]?[jt]sx?|pyi?|rs|go|java|kt|kts|swift|m|mm|h|hpp|c|cc|cpp|cs|dart|rb|php|scala|vue|svelte|html|scss|css|sql|graphql|proto|mdx?|rst|toml|json|yaml|yml|less|sass|xml|gradle|cmake|zig|lua|arb|exs?|clj|fs|fsx|hxx|cxx|cu|glsl)',name)
            and not re.search(r'(?i)(?:^|/)(?:node_modules|vendor|dist|build(?=/|$)|secrets?|credentials?|keys?|private|\.github)(?:/|\.|$)',name)
            and (Path(name).suffix not in CONFIG_SUFFIXES or MANIFEST.fullmatch(Path(name).name))
            and not any(x.endswith('.') for x in name.split('/')), 'unsafe_source_path')
    return name

def public_text(s,limit,metadata=False):
    require(isinstance(s,str) and 0<len(s)<=limit and '\0' not in s and
            not SENSITIVE.search(s) and not CONFIG_SECRET.search(s) and (not metadata or not re.search(r'@[\w-]|<@|discord\.gg/',s,re.I)),
            'unsafe_public_text')
    return s

def tracked(root):
    # Check every regular file, including ignored and untracked files.
    values={}
    for folder,dirs,names in os.walk(root, onerror=lambda _:require(False,'unreadable_workspace')):
        for name in dirs:
            require(not (Path(folder)/name).is_symlink(),'workspace_symlink')
        for name in names:
            f=Path(folder)/name
            st=f.lstat()
            require(stat.S_ISREG(st.st_mode) and st.st_nlink==1,'workspace_nonregular')
            values[f.relative_to(root).as_posix()]=[digest(f.read_bytes()),st.st_mode & 0o111]
    return values

class Job:
    def __init__(self,q):
        self.q=q
        self.repo=q['repo']
        self.session=q['session']
        self.owner,self.ownerId,self.required,self.workflow=policy(self.repo)
        require(re.fullmatch(r'[0-9]{17,20}',self.session),'bad_scope')
        self.url='https://github.com/'+self.repo
        self.route='repos/'+self.repo
        actor=api('user')
        require(actor['id']==self.ownerId and actor['login']==self.owner,'wrong_actor')
        meta=api(self.route)
        require(meta['full_name']==self.repo and meta['owner']['id']==self.ownerId and
                not meta['archived'] and not meta['disabled'] and meta['permissions']['push'],'wrong_repository')
        self.public=meta.get('visibility')=='public' and meta.get('private') is False
        base=meta['default_branch']
        require(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_./-]*',base) and '..' not in base,'unsafe_default_branch')
        self.identity=dict(repoId=meta['id'],base=base,baseSha=self.ref(base))
        token=digest(json.dumps([self.repo,self.session,self.identity['baseSha']]).encode())[:20]
        self.identity['branch']='team/'+token
        self.branch=self.identity['branch']
        self.base=base
        self.baseSha=self.identity['baseSha']
        self.mergeMethod=next((method for method,key in [('merge','allow_merge_commit'),('squash','allow_squash_merge'),
                                                          ('rebase','allow_rebase_merge')] if meta.get(key)),None)
        if q['action']!='prepare':
            require(all(str(q[k])==str(v) for k,v in self.identity.items()),'base_or_identity_changed')
        if q['action'] in ('prepare','publish'):
            root=Path(q['root'])
            require(root.is_absolute() and root!=Path('/') and not root.is_symlink(),'bad_root')
            root.mkdir(parents=True,exist_ok=True,mode=0o700)
            root=root.resolve(strict=True)
            require(root.stat().st_uid==os.getuid() and not root.stat().st_mode & 0o022,'unsafe_root')
            self.tree=root/self.session
            self.store=root/'.gitops'/self.session
            require(not any(x.is_symlink() for x in (self.tree,self.store,self.store.parent)),'workspace_symlink')
            self.gitdir=self.store/'objects.git'
            self.record=self.store/'snapshot.json'

    def ref(self,name):
        obj=api(self.route+'/git/ref/heads/'+quote(name,safe='/'))['object']
        require(obj['type']=='commit' and SHA.fullmatch(obj['sha']),'bad_ref')
        return obj['sha']

    def git(self,*args,data=None,objects=None):
        cmd=[GIT,'-c','core.hooksPath=/dev/null','-c','protocol.allow=never','-c','protocol.https.allow=always',
             '-c','credential.helper=', '-c','credential.https://github.com.helper=!/opt/homebrew/bin/gh auth git-credential',
             '-c','http.followRedirects=false','-c','commit.gpgsign=false','-c','core.attributesFile=/dev/null',
             '--git-dir='+str(self.gitdir),'--work-tree='+str(self.tree)]
        email=f'{self.ownerId}+{self.owner}@users.noreply.github.com'
        env=dict(ENV,GIT_AUTHOR_EMAIL=email,GIT_COMMITTER_EMAIL=email)
        if objects is not None:
            env['GIT_ALTERNATE_OBJECT_DIRECTORIES']=json.dumps(str(objects),ensure_ascii=False)
        return run(cmd+list(args),data,'git_'+args[0]+'_failed',120,env).decode().strip()

    def _init_snapshot(self):
        require(not self.store.exists() and not self.tree.exists(),'session_exists')
        self.store.mkdir(parents=True,mode=0o700)
        self.tree.mkdir(mode=0o700)
        run([GIT,'init','--bare','--template=',str(self.gitdir)],failure='init_failed')

    def prepare(self):
        self._init_snapshot()
        self.git('fetch','--no-tags','--no-recurse-submodules','--depth=1',self.url+'.git','refs/heads/'+self.base)
        require(self.git('rev-parse','FETCH_HEAD')==self.baseSha,'base_changed')
        self.git('update-ref','refs/heads/'+self.branch,self.baseSha)
        return self._checkout()

    def prepare_local(self,cwd):
        # Resolve HEAD in the bound checkout, including linked worktrees. Never
        # copy its working files, index, config, local remotes or hooks. Borrow
        # objects only during repack, equivalent to clone --reference --dissociate.
        cwd=Path(cwd)
        require(cwd.is_absolute() and cwd==cwd.resolve(strict=True),'invalid_local_root')
        def local_ref(*args):
            return run([GIT,'--no-replace-objects','-c','core.hooksPath=/dev/null',
                        '-c','core.fsmonitor=false','-c','protocol.allow=never','-C',str(cwd),
                        'rev-parse',*args],failure='invalid_local_git',
                       env=dict(ENV,GIT_NO_LAZY_FETCH='1',GIT_OPTIONAL_LOCKS='0')).decode().rstrip('\n')
        require(local_ref('--show-toplevel')==str(cwd),'not_project_root')
        require(local_ref('--verify','HEAD')==self.baseSha==self.q.get('baseSha',self.baseSha)
                and self.q.get('base',self.base)==self.base
                and self.q.get('repoId',self.identity['repoId'])==self.identity['repoId'],'base_changed')
        objects=Path(local_ref('--path-format=absolute','--git-path','objects'))
        require(objects.is_dir() and objects==objects.resolve(strict=True),'invalid_object_store')
        self._init_snapshot()
        (self.gitdir/'shallow').write_text(self.baseSha+'\n')
        self.git('update-ref','refs/heads/'+self.branch,self.baseSha,objects=objects)
        self.git('repack','-a',objects=objects)
        require(local_ref('--verify','HEAD')==self.baseSha,'base_changed')
        return self._checkout(cwd)

    def _checkout(self,cwd=None):
        self.git('symbolic-ref','HEAD','refs/heads/'+self.branch)
        self.git('read-tree',self.baseSha)
        modes=self.git('ls-tree','-r','--format=%(objectmode)',self.baseSha).splitlines()
        links=[]
        if cwd is not None and '160000' in modes:
            from local_snapshot import materialize
            links=materialize(cwd,self.tree,self.baseSha)
        else:
            require(set(modes)<={'100644','100755'},'unsupported_symlink_or_submodule')
            self.git('checkout-index','--all')
        save(self.record,dict(identity=self.identity,files=tracked(self.tree),links=links))
        return dict(**self.identity,path=str(self.tree))

    def publish(self):
        with (self.store/'publish.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            return self._publish()

    def _publish(self):
        q=self.q
        title=public_text(q['title'],170,True)
        body=public_text(q['body'],16000,True)
        require('\n' not in title and '\r' not in title,'invalid_title')
        snap=json.loads(self.record.read_text())
        require(snap['identity']==self.identity,'workspace_mismatch')
        files=q['files']
        require(isinstance(files,list) and len(files)==2 and
                all(isinstance(f,dict) and isinstance(f.get('paths'),list) and f['paths'] for f in files) and
                {f.get('role') for f in files}=={'codex','antigravity'},'missing_dual_assignment')
        names=[source_path(n) for f in files for n in f['paths']]
        require(len(set(n.lower() for n in names))==len(names) and set(names)==set(q['hashes']),'invalid_paths')
        if snap.get('links'):
            from local_snapshot import protect_links
            protect_links(snap['links'],names)
        before=snap['files']
        after=tracked(self.tree)
        require({n for n in before.keys()|after.keys() if before.get(n)!=after.get(n)}==set(names) and
                set(names)<=after.keys(),'unexpected_changes')
        sources={}
        for n in names:
            contents=(self.tree/n).read_bytes()
            public_text(contents.decode(),200000)
            require(q['hashes'][n]==digest(contents)==after[n][0] and after[n][1]==before.get(n,['',0])[1],
                    'review_hash_or_mode_mismatch')
            sources[n]=contents
        checkpoint=self.store/'publish.json'
        frozen=dict(repo=self.repo,identity=self.identity,files=files,hashes=q['hashes'],title=title,body=body)
        local=self.git('rev-parse','HEAD')
        state=json.loads(checkpoint.read_text()) if checkpoint.exists() else None
        previous=q.get('previousDelivery')
        start=self.baseSha
        prior=[]
        if previous is not None:
            require(isinstance(previous,dict) and state and previous.get('number')==state.get('number')
                    and type(previous.get('number')) is int and previous['number']>0
                    and previous.get('branch')==self.branch
                    and previous.get('url')==self.url+'/pull/'+str(previous['number'])
                    and SHA.fullmatch(previous.get('head','')),'invalid_prior_delivery')
            start=previous['head']
            frozen['previousHead']=start
            self.number=previous['number']
            self.prroute=self.route+'/pulls/'+str(self.number)
            self.prurl=previous['url']
            if state['request']!=frozen:
                old=state['request']
                prior=state['commits']
                require(state['stage']=='published' and prior[-1]['sha']==local==start
                        and all(old[k]==frozen[k] for k in ('repo','identity','files'))
                        and previous.get('hashes')==old['hashes']!=q['hashes'],'publication_changed')
                self.head=start
                self.pull(len(prior))
                require(self.ref(self.branch)==start,'remote_branch_changed')
                state=None
        recovered=state is not None
        if recovered:
            require(state['request']==frozen,'publication_changed')
            commits=state['commits']
            parent=commits[-1]['sha']
            require(SHA.fullmatch(parent) and local in (start,parent)
                    and self.git('rev-parse',parent+'~'+str(len(commits)))==self.baseSha,'workspace_mismatch')
            for n in names:
                require(self.git('rev-parse',parent+':'+n)==self.git('hash-object','--stdin',data=sources[n]),
                        'commit_content_changed')
        else:
            require(local==start,'workspace_mismatch')
            self.git('read-tree',start)
            commits=list(prior)
            parent=start
            for f in files:
                paths=[n for n in f['paths'] if not prior or previous['hashes'][n]!=q['hashes'][n]]
                if not paths:
                    continue
                for n in paths:
                    blob=self.git('hash-object','-w','--stdin',data=sources[n])
                    mode='100755' if after[n][1] else '100644'
                    self.git('update-index','--add','--cacheinfo',mode,blob,n)
                tree=self.git('write-tree')
                role={'codex':'Codex','antigravity':'Antigravity'}[f['role']]
                label=paths[0] if len(paths)==1 else str(len(paths))+' files'
                parent=self.git('commit-tree',tree,'-p',parent,'-m',role+' · '+label)
                scope=dict(path=paths[0]) if len(paths)==1 else dict(paths=paths)
                commits.append(dict(role=f['role'],sha=parent,**scope))
            state=dict(request=frozen,commits=commits,stage='committed')
            if previous is not None:
                state.update(number=self.number,priorCount=len(prior))
            save(checkpoint,state)
        require(set(self.git('diff','--name-only','--no-renames',self.baseSha,parent).splitlines())==set(names),
                'commit_scope')
        require(self.ref(self.base)==self.baseSha,'base_changed')
        ref='refs/heads/'+self.branch
        # The lease pins the *exact* advertised tip, even if it disappears or
        # moves backwards after inspection. Never allow a non-fast-forward.
        expected=start if previous is not None else ''
        if expected:
            require(parent!=start and self.git('merge-base',start,parent)==start,'not_fast_forward')
        if local==start:
            self.git('update-ref',ref,parent,start)
        remote=self.git('ls-remote','--refs',self.url+'.git',ref) if recovered or expected else ''
        if remote and remote.split()==[parent,ref]:
            pass  # A previous push succeeded but its response was lost.
        else:
            require(not remote or (expected and remote.split()==[expected,ref]),'remote_branch_changed')
            require(state['stage']=='committed' and (not expected or remote),'remote_branch_missing')
            if expected:
                self.head=expected
                self.pull(state['priorCount'])
                require(self.ref(self.base)==self.baseSha,'base_changed')
            self.git('push','--no-verify','--force-with-lease='+ref+':'+expected,self.url+'.git',parent+':'+ref)
        require(self.ref(self.branch)==parent and self.ref(self.base)==self.baseSha,'pushed_ref_changed')
        if state['stage']=='committed':
            state['stage']='pushed'
            save(checkpoint,state)
        pr=None
        if expected:
            self.head=parent
            pr=self.pull(len(commits))
        elif recovered:
            # Include closed PRs so a user's close is never reversed by retrying.
            matches=api(self.route+'/pulls?state=all&head='+quote(self.owner+':'+self.branch,safe='')+'&per_page=2')
            require(isinstance(matches,list) and len(matches)<=1,'ambiguous_pull')
            if matches:
                pr=matches[0]
            else:
                require('number' not in state,'pull_missing')
        if pr is None:
            pr=api(self.route+'/pulls',dict(head=self.branch,base=self.base,title=title,body=body,
                   maintainer_can_modify=False),'POST','pr_creation_unknown')
        number=pr['number']
        require(type(number)==int and number>0 and number==state.get('number',number) and
                pr['user']['id']==self.ownerId and pr['state']=='open' and
                pr['head']['repo']['id']==pr['base']['repo']['id']==self.identity['repoId'] and
                pr['head']['ref']==self.branch and pr['base']['ref']==self.base and
                pr['head']['sha']==parent and pr['base']['sha']==self.baseSha and
                pr['html_url']==self.url+'/pull/'+str(number),'unexpected_pr')
        save(checkpoint,dict(state,number=number,stage='published'))
        return dict(**self.identity,number=number,url=pr['html_url'],head=parent,commits=commits)


    def pull(self,expected_commits=None):
        p=api(self.prroute)
        if expected_commits is None:
            expected_commits=2
            if 'commits' in self.q:
                commits=self.q['commits']
                require(isinstance(commits,list) and len(commits)>=2 and
                        all(isinstance(c,dict) and SHA.fullmatch(c.get('sha','')) for c in commits)
                        and commits[-1]['sha']==self.head,'invalid_commits')
                expected_commits=len(commits)
        count=2
        if 'hashes' in self.q:
            hashes=self.q['hashes']
            require(isinstance(hashes,dict) and len(hashes)>=2 and
                    all(source_path(n) and re.fullmatch('[0-9a-f]{64}',v) for n,v in hashes.items()),
                    'invalid_hashes')
            count=len(hashes)
        require(p['number']==self.number and p['html_url']==self.prurl and p['user']['id']==self.ownerId and
                p['head']['repo']['id']==p['base']['repo']['id']==self.identity['repoId'] and
                p['head']['ref']==self.branch and p['base']['ref']==self.base and
                p['head']['sha']==self.head and p['base']['sha']==self.baseSha and p['commits']==expected_commits and
                p['changed_files']==count and not p['draft'] and not p.get('auto_merge') and
                p['state']=='open' and not p['merged'],'pr_changed_or_closed')
        return p

    def candidate(self):
        self.number=self.q['number']
        self.head=self.q['head']
        require(type(self.number)==int and self.number>0 and SHA.fullmatch(self.head),'bad_pr_identity')
        self.prroute=self.route+'/pulls/'+str(self.number)
        self.prurl=self.url+'/pull/'+str(self.number)
        require(self.q.get('url',self.prurl)==self.prurl,'unexpected_pr_url')
        return self.pull()

    def check(self):
        p=self.candidate()
        for _ in range(4):
            if p['mergeable'] is not None and p['mergeable_state']!='unknown':
                break
            time.sleep(1)
            p=self.pull()
        require(p['mergeable'] is True and p['mergeable_state']=='clean','pr_not_clean')
        commit=self.route+'/commits/'+self.head
        review_route=self.prroute+'/reviews?per_page=100'
        with ThreadPoolExecutor(max_workers=4) as pool:
            checks,status,runs,reviews=pool.map(api,[commit+'/check-runs?per_page=100',commit+'/status?per_page=100',
                self.route+'/actions/runs?head_sha='+self.head+'&per_page=100',review_route])
        require(checks['total_count']==len(checks['check_runs']) and
                all(r['status']=='completed' and r['conclusion'] in ('success','neutral','skipped')
                    for r in checks['check_runs']),'checks_unfinished_or_failed')
        require(not status['total_count'] or status['state']=='success','statuses_unfinished_or_failed')
        require(runs['total_count']==len(runs['workflow_runs']) and
                all(r['status']=='completed' and r['conclusion'] in ('success','skipped')
                    for r in runs['workflow_runs']),'actions_unfinished_or_failed')
        require(not self.required or any(ci_matches(r,self.head,self.workflow) for r in runs['workflow_runs']),
                'project_ci_required')
        check_reviews(review_route,reviews)
        require(self.ref(self.branch)==self.head and self.ref(self.base)==self.baseSha,'ref_changed')
        return dict(**self.identity,url=self.prurl,head=self.head,number=self.number,checks=checks['total_count'],
                    statuses=status['total_count'],workflows=runs['total_count'])

    def merge(self):
        result=self.check()
        require(self.mergeMethod,'no_merge_method')
        p=self.pull()
        require(p['mergeable'] is True and p['mergeable_state']=='clean','pr_not_clean')
        reply=api(self.prroute+'/merge',dict(sha=self.head,merge_method=self.mergeMethod),'PUT','merge_unknown')
        require(reply.get('merged') is True and SHA.fullmatch(reply['sha']),'merge_not_confirmed')
        merged=api(self.prroute)
        require(merged['merged'] and merged['merge_commit_sha']==reply['sha'] and
                merged['head']['sha']==self.head,'verify_merge_manually')
        return dict(**result,mergeSha=reply['sha'],merged=True)

def dispatch(q):
    methods=dict(prepare=Job.prepare,publish=Job.publish,check=Job.check,merge=Job.merge)
    require(q['action'] in methods,'unsupported_action')
    return dict(ok=True,**methods[q['action']](Job(q)))

if __name__=='__main__':
    os.umask(0o077)
    try:
        result=dispatch(json.load(sys.stdin))
    except Refused as exc:
        result=dict(ok=False,error=str(exc))
    except Exception:
        result=dict(ok=False,error='invalid_request_or_github_response')
    print(json.dumps(result))
    sys.exit(0 if result['ok'] else 1)
