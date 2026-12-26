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
it("R4: a reviewer recap approving A and listing B as queued cannot transfer A's approval to B", async()=>{
  const h=await setup();
  try {
    const p=h.fakePaperclip;
    p.submitDeveloperForReview(h.id,developer.agentId,"[share] base_sha=1111111 head_sha=aaaa111");
    p.submitReviewerDecision(h.id,actor.agentId,"approve","[share] approved aaaa111");
    p.addServerComment(h.id,{authorAgentId:developer.agentId,body:"[share] base_sha=1111111 head_sha=bbbb222"});
    // No second decision. This is the designated reviewer's ordinary progress update.
    p.addServerComment(h.id,{authorAgentId:actor.agentId,body:"[share] aaaa111 审查通过，bbbb222 仍在排队，请勿合并。"});
    await h.coordinator.syncAllThreads();
    await h.coordinator.drainOutbox();
    const binding=h.store.getThreadBindingByThreadId(h.thread)!;
    expect(binding.candidateHeadSha).toBe("bbbb222");
    expect.soft(binding.reviewedHeadSha).toBeNull();
    const cards=h.store.listOpenApprovalChallengesForIssue(h.id);
    expect.soft(cards).toHaveLength(0);
    const card=cards.find(c=>c.action==="approve");
    if(card){
      const res=await h.coordinator.handleInteraction({kind:"component",interactionId:"ix-approve",interactionToken:"test-only",receivedByBot:"paperclip",guildId:TEST_IDS.guildId,channelId:h.thread,messageId:card.discordMessageId!,userId:TEST_IDS.ownerDiscordUserId,customId:"pdt:approval:"+card.nonce});
      expect.soft(res.ok).toBe(false);
    }
    expect.soft(p.humanDecisions.length).toBe(0);
    expect((await p.getIssue(h.id)).status).not.toBe("done");
  } finally {h.store.close();}
});
