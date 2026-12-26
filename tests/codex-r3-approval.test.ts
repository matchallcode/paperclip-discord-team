import { expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { PaperclipHttpClient } from "../src/paperclip-client.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";
function makeHarness(options?: {
    useHttpPaperclip?: boolean;
}) {
    const clock = createVirtualClock("2026-12-25T10:00:00.000Z");
    const config = createTestConfig();
    const env = createTestEnv({PAPERCLIP_HUMAN_OWNER_TOKEN:TEST_IDS.humanOwnerPersonalToken});
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const paperclip = options?.useHttpPaperclip
        ? new PaperclipHttpClient({
            baseUrl: config.paperclip.baseUrl,
            boardToken: TEST_IDS.boardToken,
            fetchImpl: fakePaperclip.createFetchHandler()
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
async function setup(mode = "develop") {
    const h = makeHarness();
    const task = await h.coordinator.handleInteraction({ kind: "command", interactionId: "ix-independent", interactionToken: "test-only", receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId, userId: TEST_IDS.ownerDiscordUserId, commandName: "task", options: { project: "demo", mode, request: "Example task" } });
    return { ...h, id: task.issueId!, thread: task.threadId! };
}

const actor = TEST_IDS.bots.codex;
const developer = TEST_IDS.bots.antigravity;
for (const mode of ["control", "swap-before-click", "retract-after-review"] as const) {
  it("R3 approval: "+mode,async()=>{
    const h=await setup();
    try {
      const p=h.fakePaperclip;
      p.submitDeveloperForReview(h.id,developer.agentId,"[share] base_sha=1111111 head_sha=aaaa111");
      p.submitReviewerDecision(h.id,actor.agentId,"approve","[share] approved aaaa111");
      await h.coordinator.syncAllThreads();
      await h.coordinator.drainOutbox();
      const card=h.store.listOpenApprovalChallengesForIssue(h.id).find(c=>c.action==="approve")!;
      expect(card.candidateSha).toBe("aaaa111");
      if(mode==="swap-before-click") {
        p.addServerComment(h.id,{authorAgentId:developer.agentId,body:"[share] base_sha=1111111 head_sha=bbbb222"});
      } else if(mode==="retract-after-review") {
        p.deleteServerComment(h.id,h.store.getThreadBindingByThreadId(h.thread)!.handoffCommentId!);
        await h.coordinator.syncAllThreads({forceRescan:true});
        await h.coordinator.drainOutbox();
      }
      const res=await h.coordinator.handleInteraction({kind:"component",interactionId:"ix-approve",interactionToken:"test-only",receivedByBot:"paperclip",guildId:TEST_IDS.guildId,channelId:h.thread,messageId:card.discordMessageId!,userId:TEST_IDS.ownerDiscordUserId,customId:"pdt:approval:"+card.nonce});
      expect.soft(res.ok).toBe(mode==="control");
      expect.soft(p.humanDecisions.length).toBe(mode==="control"?1:0);
      expect((await p.getIssue(h.id)).status==="done").toBe(mode==="control");
    } finally { h.store.close(); }
  });
}

it("R3 approval: a casual reviewer note in the same polling batch cannot approve a new version", async()=>{
    const h=await setup();
    try {
      const p=h.fakePaperclip;
      p.submitDeveloperForReview(h.id,developer.agentId,"[share] base_sha=1111111 head_sha=aaaa111");
      p.submitReviewerDecision(h.id,actor.agentId,"approve","[share] approved aaaa111");
      p.addServerComment(h.id,{authorAgentId:developer.agentId,body:"[share] base_sha=1111111 head_sha=bbbb222"});
      p.addServerComment(h.id,{authorAgentId:actor.agentId,body:"[share] I have not yet reviewed bbbb222; please wait."});
      await h.coordinator.syncAllThreads();
      await h.coordinator.drainOutbox();
      expect.soft(h.store.getThreadBindingByThreadId(h.thread)?.reviewedHeadSha).toBeNull();
      expect(h.store.listOpenApprovalChallengesForIssue(h.id).length).toBe(0);
    } finally { h.store.close(); }
});
