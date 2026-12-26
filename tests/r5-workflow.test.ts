import { expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS as ids } from "./helpers/fixtures.js";

function fixture() {
  const clock = createVirtualClock("2026-12-25T10:00:00.000Z");
  const config = createTestConfig();
  const store = new StateStore(":memory:");
  const paperclip = new FakePaperclipServer({ now: clock.now });
  const discord = new FakeDiscordPlatform({ config, now: clock.now });
  const restart = () => new TeamCoordinator({ config, store, paperclip, discord, now: clock.now, env: createTestEnv() });
  const owner = {
    kind: "command", receivedByBot: "paperclip", guildId: ids.guildId,
    userId: ids.ownerDiscordUserId, interactionToken: "test-only"
  } as const;
  const request = {
    ...owner, interactionId:"r5-task", channelId:ids.parentChannelId, commandName:"task",
    options:{project:"demo",mode:"develop",request:"only project A"}
  } as const;
  const key = [ids.guildId,ids.parentChannelId,"ix:r5-task"].join(":");
  return {config, store, paperclip, discord, restart, owner, request, key};
}

for (const change of ["replay","repo","identity","channel","legacy"] as const) {
  it("R5: pending task cannot cross a frozen identity boundary: "+change, async()=>{
    const {config,store,paperclip,restart,request,key}=fixture();
    try {
      vi.spyOn(paperclip,"createIssue").mockRejectedValueOnce(new Error("offline"));
      expect((await restart().handleInteraction(request)).ok).toBe(false);
      const record=store.getInboundEventLease(key)!;
      expect(record.status).toBe("failed");
      if(change==="repo") config.projects.demo!.repoAlias="unrelated";
      if(change==="identity") config.discord.humanUserMap![request.userId]!.paperclipUserId="another-user";
      if(change==="channel") config.discord.parentChannelId="3000000000000000200";
      if(change==="legacy"){
        const payload=JSON.parse(record.interactionPayloadJson!);
        delete payload.frozenIdentity;
        store.recordInboundArtifacts(key,{interactionPayloadJson:JSON.stringify(payload)},record.updatedAt);
      }
      if(change==="replay"){
        config.projects.demo!.projectId="00000000-0000-4000-8000-000000000399";
        await restart().handleInteraction(request);
      }
      await restart().recoverOnStartup();
      expect(paperclip.issues.size).toBe(0);
      expect(paperclip.wakeupCalls).toHaveLength(0);
      expect(store.getInboundEventLease(key)?.status).toBe("needs_manual_recovery");
    } finally {store.close()}
  });
}

it("R5: inherited hold on a different project is never released",async()=>{
  const {restart,store,request,paperclip,owner}=fixture();
  try {
    const c=restart();
    const task=await c.handleInteraction(request);
    const other=await paperclip.createIssue({companyId:ids.companyId,projectId:"00000000-0000-4000-8000-000000000399",
      title:"Unrelated epic",description:"Fixture",status:"todo",idempotencyKey:"other-epic"});
    paperclip.configureExternalPauseHold(task.issueId!,{holdId:"foreign-hold",rootIssueId:other.issue.id,isRoot:false,reason:"external"});
    const res=await c.handleInteraction({...owner,interactionId:"resume-r5",channelId:task.threadId!,commandName:"resume",options:{}});
    expect(res.ok).toBe(false);
    expect((await paperclip.getTreeControlState(task.issueId!)).activePauseHold?.holdId).toBe("foreign-hold");
  } finally { store.close(); }
});

it("R5: a substituted human approver on read-back must block promotion",async()=>{
  const {restart,store,request,paperclip}=fixture();
  try {
    const read=paperclip.getIssue.bind(paperclip);
    vi.spyOn(paperclip,"getIssue").mockImplementationOnce(async id=>{
      const issue=await read(id);
      const stage=issue.executionPolicy!.stages.find(s=>s.type==="approval")!;
      stage.participants=[{type:"user",userId:"unrelated-human"}];
      return issue;
    });
    const res=await restart().handleInteraction(request);
    expect(res.ok).toBe(false);
    expect(paperclip.wakeupCalls).toHaveLength(0);
    expect([...paperclip.issues.values()][0]?.status).toBe("backlog");
  } finally {store.close()}
});
