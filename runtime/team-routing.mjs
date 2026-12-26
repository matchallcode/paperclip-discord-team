// Deployment-only adapter. No sockets, credential lookups or jobs at import time.
// await runCliStart(createMuseRuntime({config, env, museBoardToken, museResponsibleUserId}))
import { createHash } from "node:crypto";
import {
  DiscordMultiBotClient, MuseGate, PaperclipHttpClient, StateStore, TeamCoordinator,
  evaluateMuseReadiness, validateAndSanitizeMuseBrief, validateConfig
} from "./build/index.js";
import { collectBotTokens } from "./build/cli.js";

const LOCAL = "http://127.0.0.1:43121";
const MUSE = "http://127.0.0.1:43122";
function requireScope(ok, reason = "scope mismatch") {
  if (!ok) throw new Error("Paperclip routing refused: " + reason);
}
const uuid = id => typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
const digest = value => createHash("sha256").update(value).digest("hex");

// Preserve the native client prototype. The coordinator checks instanceof to
// suppress duplicate wakeups on promotion and to verify formal review activity.
export function routePaperclip({config, store, local, muse, museResponsibleUserId}) {
  const museId = config.bots.muse?.paperclipAgentId;
  const localIds = new Set([config.bots.codex.paperclipAgentId, config.bots.antigravity.paperclipAgentId]);
  const projects = Object.values(config.projects);
  const external = projects.filter(p => p.allowedAgentIds.includes(museId));
  const internal = projects.filter(p => !p.allowedAgentIds.includes(museId));
  requireScope(external.length === 1 && internal.length && museId && !localIds.has(museId));
  const [research] = external;
  const company = internal[0].companyId;
  requireScope(company && research.companyId && company !== research.companyId &&
    internal.every(p => p.companyId === company && p.projectId !== research.projectId));
  requireScope(config.muse.enabled && config.paperclip.deploymentMode === "authenticated" &&
    config.discord.allowedHumanDiscordUserIds.length === 1 && museResponsibleUserId?.trim(), "research identity");
  const issues = new Map(), runs = new Map();
  function projectFor(companyId, projectId) {
    const p = projects.find(x => x.companyId === companyId && x.projectId === projectId);
    requireScope(p, "unrecognized project");
    return p;
  }
  function remember(id, p) {
    requireScope(uuid(id) && (!issues.has(id) || issues.get(id) === p), "issue identity conflict");
    issues.set(id,p);
  }
  for (const binding of store.listThreadBindings()) {
    const p = projectFor(binding.companyId,binding.projectId);
    if (p === research) requireScope(binding.mode === "discuss" &&
      binding.discussParticipants.length === 1 && binding.discussParticipants[0] === museId);
    remember(binding.rootIssueId,p);
    for (const child of store.listDelegatedChildTasks(binding.rootIssueId)) {
      requireScope(p !== research && child.companyId === p.companyId && child.projectId === p.projectId);
      remember(child.childIssueId,p);
    }
  }
  // Slash commands can have a persisted issue before the thread binding exists.
  for (const event of store.listIncompleteInboundEvents("9999-12-31T23:59:59.999Z")) {
    if (event.targetKind !== "slash_task" || !event.createdIssueId || issues.has(event.createdIssueId)) continue;
    let frozen;
    try { frozen = JSON.parse(event.interactionPayloadJson ?? "{}").frozenIdentity; }
    catch { continue; } // coordinator will quarantine malformed leases
    if (frozen?.companyId === company) remember(event.createdIssueId, projectFor(company,frozen.projectId));
  }
  function scope(id) {
    const b = store.getThreadBindingByRootIssueId(id);
    if (b) remember(id, projectFor(b.companyId,b.projectId));
    const p = issues.get(id);
    requireScope(p,"unbound issue");
    return p;
  }
  const client = p => p === research ? muse : local;
  function checked(issue, p, id) {
    requireScope(issue?.id === id && issue.companyId === p.companyId && issue.projectId === p.projectId);
    if (p === research) requireScope(!issue.parentId && (!issue.assigneeAgentId || issue.assigneeAgentId === museId));
    else requireScope(issue.assigneeAgentId !== museId);
    remember(id,p);
    return issue;
  }
  const read = async (id, p = scope(id)) => checked(await client(p).getIssue(id),p,id);
  async function localWrite(id) {
    const p = scope(id);
    requireScope(p !== research, "separate Muse authority");
    await read(id,p);
    return p;
  }
  function allowedAgent(p,agent) {
    requireScope(p !== research && localIds.has(agent) && p.allowedAgentIds.includes(agent),"agent mismatch");
  }
  function museOnly(co,agent) {
    requireScope(co === research.companyId && agent === museId, "binding mismatch");
    return muse;
  }
  function recordRun(id,p) {
    if (id) {
      requireScope(uuid(id) && (!runs.has(id) || runs.get(id) === p));
      runs.set(id,p);
    }
  }
  for (const row of store.listPendingDiscussRoundDispatches()) {
    const p = issues.get(row.rootIssueId);
    if (p && p !== research && p.allowedAgentIds.includes(row.participantAgentId)) recordRun(row.wakeupRunId,p);
  }
  async function wake(method,id,agent,opts) {
    const p = await localWrite(id);
    allowedAgent(p,agent);
    if (opts?.payload?.rootIssueId) requireScope(scope(opts.payload.rootIssueId) === p);
    const result = await local[method](id,agent,opts);
    recordRun(result.runId,p);
    return result;
  }
  // Never inherit a usable raw request path or a default board key.
  return Object.freeze(Object.assign(Object.create(PaperclipHttpClient.prototype), {
    request() { throw new Error("Unrouted Paperclip request"); },
    async createIssue(input) {
      const p = projectFor(input.companyId,input.projectId);
      requireScope(p !== research,"Muse writes belong to the discussion adapter");
      {
        if (input.assigneeAgentId) allowedAgent(p,input.assigneeAgentId);
        if (input.parentId) requireScope(await localWrite(input.parentId) === p);
        if (input.executionPolicy) requireScope(!JSON.stringify(input.executionPolicy).includes(museId));
      }
      const result = await client(p).createIssue(input);
      checked(result.issue,p,result.issue.id);
      return result;
    },
    async createChildIssue(id,input) {
      const p = await localWrite(id);
      requireScope(!input.projectId || input.projectId === p.projectId);
      if (input.assigneeAgentId) allowedAgent(p,input.assigneeAgentId);
      if (input.executionPolicy) requireScope(!JSON.stringify(input.executionPolicy).includes(museId));
      const result = await local.createChildIssue(id,input);
      requireScope(result.issue.parentId === id);
      checked(result.issue,p,result.issue.id);
      return result;
    },
    getIssue: id => read(id),
    async listChildIssues(id,co) {
      const p = scope(id);
      requireScope(p.companyId === co);
      if (p === research) return [];
      const rows = await local.listChildIssues(id,co);
      return rows.filter(x => x.companyId === co && x.projectId === p.projectId && x.parentId === id)
        .map(x => checked(x,p,x.id));
    },
    async promoteIssue(id,version,status="todo") {
      const p = scope(id), before = await read(id,p);
      requireScope(p !== research,"Only discussion adapter can start Muse");
      return checked(await client(p).promoteIssue(id,version,status),p,id);
    },
    async listComments(id,opts) {
      const p = scope(id);
      const rows = await client(p).listComments(id,opts);
      return rows.filter(r => r.issueId === id && (p === research ? r.authorAgentId === museId : r.authorAgentId !== museId));
    },
    async postComment(id,input) { await localWrite(id); return local.postComment(id,input); },
    listIssueActivity(id) { return client(scope(id)).listIssueActivity(id); },
    async listActiveIssueRuns(id) {
      const p = scope(id), rows = await client(p).listActiveIssueRuns(id);
      return rows?.filter(r => r.issueId === id && (!r.companyId || r.companyId === p.companyId) &&
        (p === research ? r.agentId === museId : localIds.has(r.agentId))).map(r => {recordRun(r.id,p); return r;}) ?? null;
    },
    assignAndWake: (id,agent,opts) => wake("assignAndWake",id,agent,opts),
    wakeAgent: (id,agent,opts) => wake("wakeAgent",id,agent,opts),
    async getHeartbeatRun(id) {
      const p = runs.get(id);
      if (!p) return null; // no speculative cross-instance probe
      const r = await client(p).getHeartbeatRun(id);
      if (r) requireScope(r.id === id && (!r.companyId || r.companyId === p.companyId) &&
        (!r.issueId || scope(r.issueId) === p) && (p === research ? r.agentId === museId : localIds.has(r.agentId)));
      return r;
    },
    async pauseIssueTree(id,reason) {
      const p = scope(id); await read(id,p);
      return client(p).pauseIssueTree(id,p === research ? "Research paused by operator" : reason);
    },
    getTreeControlState(id) { return client(scope(id)).getTreeControlState(id); },
    async releaseIssueTreeHold(id,hold,opts) {
      await localWrite(id); return local.releaseIssueTreeHold(id,hold,opts);
    },
    async submitHumanExecutionDecision(input) {
      await localWrite(input.issueId); return local.submitHumanExecutionDecision(input);
    },
    getMuseBinding(co,agent) { return museOnly(co,agent).getMuseBinding(co,agent); },
    revokeMuseBinding(co,agent,reason) { return museOnly(co,agent).revokeMuseBinding(co,agent,reason); },
    attestMuseStop(input) { return museOnly(input.companyId,input.agentId).attestMuseStop(input); },
    attestMuseDetectorCleanup(input) { return museOnly(input.companyId,input.agentId).attestMuseDetectorCleanup(input); }
  }));
}

export function createMuseRuntime({config,env,museBoardToken,museResponsibleUserId}) {
  validateConfig(config,{env});
  const boardToken = env[config.paperclip.boardTokenEnv]?.trim();
  requireScope(config.paperclip.baseUrl.replace(/\/+$/,"") === LOCAL &&
    boardToken && museBoardToken?.trim() && boardToken !== museBoardToken.trim(), "distinct loopback boards required");
  const fetchImpl = async (url,init) => {
    if (url.startsWith(MUSE + "/") && init.method !== "GET") {
      const check = await fetch(MUSE + "/api/health", {redirect:"error",signal:init.signal});
      requireScope(check.ok && (await check.json()).deploymentMode === "authenticated","Muse authentication");
    }
    return fetch(url,{...init,redirect:"error"});
  };
  const local = new PaperclipHttpClient({baseUrl:LOCAL,boardToken,fetchImpl});
  const muse = new PaperclipHttpClient({baseUrl:MUSE,boardToken:museBoardToken,fetchImpl});
  const store = new StateStore(config.reliability.stateDbPath);
  try {
    const paperclip = routePaperclip({config,store,local,muse,museResponsibleUserId});
    const tokens = collectBotTokens(config,env);
    const discord = new DiscordMultiBotClient({config,tokens});
    const museGate = new MuseGate(config,paperclip,store);
    // Human approval links must point at the local UI. Only the Muse gate uses the public origin.
    const uiConfig = {...config, paperclip:{...config.paperclip,publicBaseUrl:null,deploymentMode:"local_trusted"}};
    const coordinator = new TeamCoordinator({config:uiConfig,paperclip,discord,store,museGate,env});
    return {config,env,tokens,discord,store,coordinator,paperclip};
  } catch(error) { store.close(); throw error; }
}
