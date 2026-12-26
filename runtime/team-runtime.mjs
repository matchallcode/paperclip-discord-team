import {startupGap} from './gap.mjs';
import {install} from './team.mjs';
// Opt-in replacement launcher. Never run a second Gateway alongside bridge.py.
import fs from "node:fs";
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {pathToFileURL} from "node:url";
import {DiscordMultiBotClient, PaperclipHttpClient, StateStore, TeamCoordinator, MuseGate} from "./build/index.js";
import {runCliStart,collectBotTokens} from "./build/cli.js";
import {validateConfig, isBareHttpsOrigin, getEnabledBots} from "./build/config.js";
import {createMuseRuntime} from "./team-routing.mjs";

const origin = "http://127.0.0.1:43122";
const uuid = v => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
function check(ok, code) {
  if (!ok) throw new Error(code);
}
const validTime = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now() + 30_000;

// Mirror muse.py dispatchable. Binding, credentials and receipt checks below
// must still pass before the adapter is actually enabled.
export function dispatchableMuse(agent) {
  return ["idle","active","running"].includes(agent.status) ||
    (agent.status==="error" && agent.lifecycleState==="ready" && !agent.pauseReason &&
     agent.errorReason==="Muse assignment acceptance or execution authority expired.");
}

export async function verifiedConfig({base,trial,env,boardToken,fetchImpl=fetch}) {
  const {agentId,projectId,companyId,userId,publicBaseUrl} = trial;
  check([agentId,projectId,companyId].every(uuid) && typeof userId === "string" && userId.trim() &&
    typeof publicBaseUrl === "string" && isBareHttpsOrigin(publicBaseUrl), "trial_metadata");
  check(base.paperclip.baseUrl === "http://127.0.0.1:43121" && !base.bots.muse.enabled &&
    !base.muse.enabled && base.discord.allowedHumanDiscordUserIds.length === 1 &&
    Object.keys(base.projects).length === 1 && base.projects.demo.companyId !== companyId &&
    base.projects.demo.projectId !== projectId && !base.projects.demo.allowedAgentIds.includes(agentId), "isolation");
  check(env[base.bots.muse.tokenEnv]?.trim() && boardToken?.trim() &&
    boardToken !== env[base.paperclip.boardTokenEnv], "independent_keys");
  const get = async path => {
    const resp = await fetchImpl(origin+"/api/"+path, {redirect:"error",signal:AbortSignal.timeout(6000),
      headers:{Authorization:"Bearer "+boardToken,Accept:"application/json"}});
    check(resp.ok,"board_unavailable");
    return resp.json();
  };
  const health = await get("health");
  check(health.status === "ok" && health.deploymentMode === "authenticated", "authentication");
  const root = "companies/"+companyId+"/";
  const info = await get(root+"agents/"+agentId+"/muse-binding");
  const b = info.binding;
  check(info.enabled === true && info.publicOrigin === publicBaseUrl &&
    b?.status === "ready" && b.credentialState === "active" && b.paired === true &&
    b.receiverDetected === true && b.backgroundReplyVerified === true &&
    validTime(b.lastReceiverContactAt) && validTime(b.lastVerifiedReplyAt) &&
    b.uncertainOperations === 0 && b.pendingInputs === 0 && !b.cleanup?.pending &&
    b.stop?.status === "none", "unverified");
  const projects = await get(root+"projects");
  check(Array.isArray(projects) && projects.length === 1 && projects[0].id === projectId &&
    projects[0].companyId === companyId && projects[0].name === "Muse isolated trial", "research_scope");
  const agents = await get(root+"agents");
  check(Array.isArray(agents) && agents.length === 1 && agents[0].id === agentId &&
    agents[0].companyId === companyId && agents[0].adapterType === "paperclip_runner" &&
    dispatchableMuse(agents[0]), "agent_scope");
  const config = structuredClone(base);
  Object.assign(config.paperclip,{deploymentMode:"authenticated",publicBaseUrl});
  Object.assign(config.bots.muse,{enabled:true,paperclipAgentId:agentId});
  config.muse = {enabled:true,requireVerifiedReply:true,enableNativeRunnerFlag:true,enableMuseFlag:true};
  // The shared validator requires two distinct local development defaults.
  // The dedicated research project rejects slash/child/approval writes via routePaperclip.
  config.projects.research = {
    companyId,projectId,repoAlias:"muse-research",
    defaultDeveloperAgentId:config.bots.antigravity.paperclipAgentId,
    defaultReviewerAgentId:config.bots.codex.paperclipAgentId,
    allowedAgentIds:[agentId,config.bots.codex.paperclipAgentId,config.bots.antigravity.paperclipAgentId],
    maxDiscussParticipants:1, requireSharePrefix:true
  };
  return validateConfig(config,{env});
}

async function main() {
  const command=process.argv[2];
  check(["muse-start","muse-check"].includes(command),"command");
  const base=JSON.parse(fs.readFileSync(0,"utf8"));
  const boardToken=process.env.MUSE_TRIAL_BOARD_TOKEN;
  delete process.env.MUSE_TRIAL_BOARD_TOKEN;
  const env=process.env;
  validateConfig(base,{env});
  for(const role of ["claw","dot","dot2","grok","qwen"]) {
    if(base.bots[role]) check(getEnabledBots(base).some(b=>b.role===role),"native_bot_config_support");
  }
  let config,trial;
  try {
    const path=new URL("trial.json",import.meta.url);
    const stat=fs.lstatSync(path);
    check(stat.isFile() && stat.uid===process.getuid() && !(stat.mode & 0o077),"trial_file");
    trial=JSON.parse(fs.readFileSync(path,"utf8"));
    config=await verifiedConfig({base,trial,env,boardToken});
  } catch {
    console.error("Muse unverified or unavailable. No Muse dispatch authorized.");
    if (command==="muse-check") {process.exitCode=1;return;}
  }
  if (command==="muse-check") {console.log("Muse preflight verified. No gateway started.");return;}
  let runtime;
  if (config) runtime=createMuseRuntime({config,env,museBoardToken:boardToken,
    museResponsibleUserId:trial.userId});
  else {
    // A Muse outage must not turn off native mentions for the other agents.
    delete env[base.bots.muse.tokenEnv];
    const tokens=collectBotTokens(base,env);
    const discord=new DiscordMultiBotClient({config:base,tokens});
    const store=new StateStore(base.reliability.stateDbPath);
    const paperclip=new PaperclipHttpClient({baseUrl:base.paperclip.baseUrl,boardToken:env[base.paperclip.boardTokenEnv]});
    const museGate=new MuseGate(base,paperclip,store);
    runtime={config:base,env,tokens,discord,store,paperclip};
    runtime.coordinator=new TeamCoordinator({...runtime,museGate});
  }
  install(runtime);
  const gap=startupGap(runtime,Date.now()-Math.floor(process.uptime()*1000));
  const running=await runCliStart(runtime);
  void gap.start(running.supervisor);
  console.log(config?"Discord bridge started with team discussion.":"Discord bridge started without Muse.");
  let closing=false, sync;
  const refresh=()=>{
    if(closing||sync||!fs.existsSync(new URL('./owner-tools.json',import.meta.url)))return;
    const script=fileURLToPath(new URL('./native_sync.py',import.meta.url));
    const {HOME,PATH,LANG,PDT_CODEX_BIN}=process.env;
    sync=spawn('/opt/homebrew/bin/python3',['-B',script],{
      env:{HOME,PATH,LANG,PDT_CODEX_BIN},stdio:'ignore',timeout:90000});
    sync.on('error',()=>{runtime.syncFault=true;});
    sync.once('close',code=>{
      sync=undefined;
      if(closing)return;
      if(code!==0&&!runtime.syncFault)console.warn('Native project sync failed or timed out.');
      runtime.syncFault=code!==0;
      void runtime.refreshCards().catch(()=>console.warn('Project card update unavailable.'));
    });
    return true;
  };
  let requested=0;
  runtime.refreshNative=()=>{if(Date.now()-requested<10000)return false;requested=Date.now();return refresh()};
  const interval=setInterval(refresh,30000);
  interval.unref();
  refresh();
  const shutdown=async()=>{
    if (closing) return;
    closing=true;
    clearInterval(interval);
    sync?.kill();
    gap.stop();
    try {await running.stop();} finally {process.exit(0);}
  };
  process.once("SIGTERM",shutdown);
  process.once("SIGINT",shutdown);
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(()=>{ console.error("Discord bridge initialization failed."); process.exitCode=1; });
}