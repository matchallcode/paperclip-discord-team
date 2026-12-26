import { expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { PaperclipHttpClient } from "../src/paperclip-client.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";
function makeHarness(options?: {
    useHttpPaperclip?: boolean; transport?: (base:typeof fetch)=>typeof fetch;
}) {
    const clock = createVirtualClock("2026-12-25T10:00:00.000Z");
    const config = createTestConfig();
    const env = createTestEnv();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const paperclip = options?.useHttpPaperclip
        ? new PaperclipHttpClient({
            baseUrl: config.paperclip.baseUrl,
            boardToken: TEST_IDS.boardToken,
            fetchImpl: (options.transport ?? (base=>base))(fakePaperclip.createFetchHandler())
        })
        : fakePaperclip;
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(":memory:");
    const coordinator = new TeamCoordinator({
        config,
        paperclip,
        discord,
        store,
        env,
        now: clock.now
    });
    return { clock, config, env, fakePaperclip, paperclip, discord, store, coordinator };
}
const actor = TEST_IDS.bots.codex;
function start(h: ReturnType<typeof makeHarness>) {
  h.fakePaperclip.deferConcurrentExecutionOnSameIssue=true;
  return h.coordinator.handleInteraction({
    kind:"command",interactionId:"ix-child",interactionToken:"test-only",
    receivedByBot:"paperclip",guildId:TEST_IDS.guildId,channelId:TEST_IDS.parentChannelId,
    userId:TEST_IDS.ownerDiscordUserId,commandName:"task",
    options:{project:"demo",mode:"discuss",request:"assignment wake"}
  });
}

for (const scenario of ["queued","empty","unavailable"]) {
  it("R5: native assigned todo child uses only the upstream wakeup, run probe "+scenario, async()=>{
    const h=makeHarness({useHttpPaperclip:true,transport:base=>async(url,init)=>{
      if (String(url).endsWith("/runs")) {
        if(scenario==="unavailable") return Response.json({}, {status:503});
        return Response.json(scenario==="queued" ? [{id:"queued-run",status:"queued",agentId:actor.agentId}] : []);
      }
      const res=await base(url,init);
      if(String(url).endsWith("/children") && init?.method==="POST") {
        const {issue}=await res.json() as {issue: object};
        return Response.json(issue,{status:201});
      }
      return res;
    }});
    try {
      const task=await start(h);
      const child=h.store.getActiveDelegatedChildTask(task.issueId!,actor.agentId)!;
      expect(child.childIssueId).toBeTruthy();
      expect(h.fakePaperclip.wakeupCalls.filter(w=>w.issueId===child.childIssueId)).toHaveLength(0);
      const event=h.store.listAuditLogs({issueId:child.childIssueId}).find(e=>e.action==="agent_wakeup_dispatched")!;
      expect(event.outcome).toBe(scenario==="queued"?"accepted_queued":"unconfirmed");
    } finally {h.store.close()}
  });
}

for(const scenario of ["invisible","ambiguous"]) {
  it("R5: unresolved child creation stays pending after restart, "+scenario,async()=>{
    const h=makeHarness();
    const create=h.fakePaperclip.createChildIssue.bind(h.fakePaperclip);
    vi.spyOn(h.fakePaperclip,"createChildIssue").mockImplementation(async(parent,input)=>{
      await create(parent,input);
      throw new Error("timeout after commit");
    });
    try {
      await start(h);
      const [intent]=h.store.listPendingDelegatedChildIntents();
      expect(intent).toBeDefined();
      const child=[...h.fakePaperclip.issues.values()].find(i=>i.parentId===intent!.rootIssueId)!;
      const lookup=vi.spyOn(h.fakePaperclip,"listChildIssues").mockResolvedValue(
        scenario==="invisible"?[]:[child,{...child,id:"other-child"}]
      );
      await h.coordinator.recoverOnStartup();
      expect(h.store.listPendingDelegatedChildIntents()).toHaveLength(1);
      expect(h.store.getActiveDelegatedChildTask(intent!.rootIssueId,actor.agentId)).toBeNull();
      lookup.mockRestore();
      await h.coordinator.recoverOnStartup();
      expect(h.store.getActiveDelegatedChildTask(intent!.rootIssueId,actor.agentId)?.childIssueId).toBe(child.id);
      expect(h.fakePaperclip.childIssueCalls).toHaveLength(1);
    } finally {h.store.close()}
  });
}
