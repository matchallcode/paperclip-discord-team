"""Start one shared Discord gateway using the installed upstream SDK."""
import json, os, pathlib, sys, urllib.request as ur
from deployment import ROOT as root, deployment, read

class NoRedirect(ur.HTTPRedirectHandler):
 def redirect_request(self,*args): return None
http=ur.build_opener(NoRedirect())
def api(path,key):
 req=ur.Request('http://127.0.0.1:43121/api/'+path,headers={'Authorization':'Bearer '+key})
 with ur.build_opener(ur.ProxyHandler({}),NoRedirect()).open(req,timeout=30) as response:
  return json.load(response)

os.umask(0o077)
os.chdir(root)
settings=deployment()
cfg=json.loads((root/'paperclip-team.example.json').read_text())
guild,channel,apps=(settings[name] for name in ('guild','channel','apps'))
if set(apps)!={'paperclip','codex','antigravity','muse'} or len(set(apps.values()))!=4 or any(not isinstance(s,str) or not s.isascii() or not s.isdecimal() or not 17<=len(s)<=20 for s in [guild,channel,*apps.values()]):
 raise SystemExit('invalid Discord identity pins')
env=dict(PATH='/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/bin:/bin',HOME=os.environ['HOME'],LANG='en_US.UTF-8')
for name in ('PDT_CODEX_BIN','PDT_AGY_BIN','SSH_AUTH_SOCK'):
 if os.getenv(name): env[name]=os.environ[name]
def require(test,msg):
 if not test: raise SystemExit(msg)
def dc(url,v):
 req=ur.Request('https://discord.com/api/v10/'+url,headers={'Authorization':'Bot '+v,'User-Agent':'DiscordBot (https://github.com/matchallcode/paperclip-discord-team, 0.1)'})
 try:
  with http.open(req,timeout=12) as r:
   require(r.geturl()==req.full_url,'unexpected redirect')
   return json.load(r)
 except ur.HTTPError as e:raise SystemExit('Discord HTTP '+str(e.code))
command=sys.argv[1] if len(sys.argv)>1 else 'muse-check'
require(command in ('muse-check','muse-start'),'use muse-check or muse-start')
# Never provision a missing board or replace a key in this optional launcher.
local_key=read('PAPERCLIP_BOARD_TOKEN')
require(local_key,'local board unavailable')
owner=None
for role,id in apps.items():
 b=cfg['bots'][role]
 b['applicationId']=b['botUserId']=id
 token=read(b['tokenEnv'])
 if not token:print(role,'pending MFA');continue
 me=dc('users/@me',token)
 require(me['id']==id and me.get('bot'),role+' identity mismatch')
 print(role,'verified')
 if role=='paperclip':
  g=dc('guilds/'+guild,token)
  ch=dc('channels/'+channel,token)
  require(g['id']==guild and g['name']==settings['guildName'] and ch['guild_id']==guild and ch['name']==settings['channelName'] and any(x['id']==guild and int(x['deny'])&1024 for x in ch['permission_overwrites']),'scope mismatch')
  owner=g['owner_id']
 if b['enabled'] or role=='muse':env[b['tokenEnv']]=token
require(owner and all(env.get(cfg['bots'][r]['tokenEnv']) for r in ('paperclip','codex','antigravity')),'No gateway started')
# Optional external identities are still verified by the shared BotSupervisor.
native_path=root/'team-bots.json'
if native_path.exists():
 require(not native_path.is_symlink() and native_path.is_file() and native_path.stat().st_uid==os.getuid(),'invalid team bot file')
 native=json.loads(native_path.read_text())
 require(isinstance(native,dict) and set(native) in ({'claw','dot'},{'claw','dot','dot2'}),'invalid team bots')
 seen_ids=set(apps.values())
 for role,display,suffix in [('claw','OpenClaw','OPENCLAW'),('dot','OpenAI Dot','DOT'),('dot2','OpenAI Dot 2','DOT2')]:
  if role not in native:continue
  botid=native[role]
  require(isinstance(botid,str) and botid.isascii() and botid.isdecimal() and 17<=len(botid)<=20 and botid not in seen_ids,'invalid '+role+' identity')
  seen_ids.add(botid)
  token_env='DISCORD_BOT_TOKEN_'+suffix
  token=read(token_env)
  if not token:
   print(role,'not enabled: missing credential')
   continue
  cfg['bots'][role]=dict(role=role,displayName=display,applicationId=botid,botUserId=botid,tokenEnv=token_env,enabled=True,hasMessageContentIntent=False)
  env[token_env]=token
ids=json.load(open('ids.json'))
ag=open('agy/agent').read().strip()
for role,a in [('antigravity',ag),('codex',ids['codex'])]:
 info=api('agents/'+a,key=local_key)
 require(info['companyId']==ids['companyId'] and info['name'].lower()==role and info['status'] in ('idle','running','active'),role+' unavailable')
 cfg['bots'][role]['paperclipAgentId']=a
cfg['discord']=dict(guildId=guild,parentChannelId=channel,allowedHumanDiscordUserIds=[owner],humanUserMap={owner:dict(paperclipUserId='local-board',displayName='Owner')})
cfg['paperclip']['baseUrl']='http://127.0.0.1:43121'
cfg['projects']['demo'].update(separateDiscussionTasks=True,companyId=ids['companyId'],projectId=ids['projectId'],allowedAgentIds=[ag,ids['codex']],defaultReviewerAgentId=ids['codex'],defaultDeveloperAgentId=ag)
cfg['reliability']['stateDbPath']=str(root/'discord.sqlite')
env['PAPERCLIP_BOARD_TOKEN']=local_key
# Send nonsecret config over stdin only. Never overwrite the live 3-bot bridge.json.
trial_key=read('MUSE_TRIAL_BOARD_TOKEN')
if trial_key:env['MUSE_TRIAL_BOARD_TOKEN']=trial_key
rd,wr=os.pipe()
payload=json.dumps(cfg).encode()
require(len(payload)<8192,'invalid local configuration size')
with os.fdopen(wr,'wb') as stream:stream.write(payload)
os.dup2(rd,0)
os.close(rd)
os.execve('/opt/homebrew/opt/node@24/bin/node',['node',str(root/'team-runtime.mjs'),command],env)
