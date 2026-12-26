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
    const env = createTestEnv();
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
it("R3: unshared note must not consume failed second-round dispatch", async()=>{
 const h=await setup("discuss");
 try {
   for(const bot of [actor,developer]) h.fakePaperclip.addServerComment(h.id,{authorAgentId:bot.agentId,body:"[share] independent "+bot.agentId});
   vi.spyOn(h.fakePaperclip,"wakeAgent").mockRejectedValueOnce(new Error("temporary 503 before acceptance"));
   await h.coordinator.syncThread(h.thread);
   const failed=h.store.listPendingDiscussRoundDispatches(h.thread);
   expect(failed).toHaveLength(1);
   const id=failed[0]!.participantAgentId;
   h.fakePaperclip.addServerComment(h.id,{authorAgentId:id,body:"Draft note for later; not shared"});
   const before=h.fakePaperclip.wakeupCalls.length;
   await h.coordinator.syncThread(h.thread);
   await h.coordinator.syncThread(h.thread);
   expect(h.store.getThreadBindingByThreadId(h.thread)?.discussRespondedInRound).not.toContain(id);
   expect(h.fakePaperclip.wakeupCalls.slice(before).map(w=>w.agentId)).toEqual([id]);
 } finally {h.store.close()}
});

it("R3: second-page delivered round-two response must suppress retry", async()=>{
 const h=await setup("discuss");
 try {
   for(const bot of [actor,developer]) h.fakePaperclip.addServerComment(h.id,{authorAgentId:bot.agentId,body:"[share] independent "+bot.agentId});
   vi.spyOn(h.fakePaperclip,"wakeAgent").mockRejectedValueOnce(new Error("timeout after acceptance"));
   await h.coordinator.syncThread(h.thread);
   const failed=h.store.listPendingDiscussRoundDispatches(h.thread);
   expect(failed).toHaveLength(1);
   const id=failed[0]!.participantAgentId;
   for(let i=0;i<50;i++) h.fakePaperclip.addServerComment(h.id,{body:"Internal status "+i,internal:true});
   h.fakePaperclip.addServerComment(h.id,{authorAgentId:id,body:"[share] real second round response"});
   const before=h.fakePaperclip.wakeupCalls.length;
   await h.coordinator.syncThread(h.thread);
   expect(h.store.getThreadBindingByThreadId(h.thread)?.discussRespondedInRound).toContain(id);
   expect(h.fakePaperclip.wakeupCalls.slice(before).map(w=>w.agentId)).toEqual([]);
 } finally {h.store.close()}
});
