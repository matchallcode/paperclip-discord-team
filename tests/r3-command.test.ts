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
it("R3: status must not publish raw backend diagnostics to the whole thread", async()=>{
 const h=await setup();
 try {
   const marker="PRIVATE_DIAGNOSTIC_SAMPLE";
   vi.spyOn(h.fakePaperclip,"getIssue").mockRejectedValueOnce(new Error(marker));
   await h.coordinator.handleInteraction({kind:"command", interactionId:"ix-status",interactionToken:"dummy-status",receivedByBot:"paperclip",guildId:TEST_IDS.guildId,channelId:h.thread,userId:TEST_IDS.ownerDiscordUserId,commandName:"status",options:{}});
   const edit=h.discord.interactionEdits.at(-1)!;
   expect(edit.interactionId).toBe("ix-status");
   expect(edit.ephemeral ? "" : edit.content).not.toContain(marker);
 } finally {h.store.close()}
});
it("R3: failed task readback must leave a recoverable binding, not two untracked resources",async()=>{
 const h=makeHarness();
 try {
   vi.spyOn(h.fakePaperclip,"getIssue").mockRejectedValueOnce(new Error("readback unavailable"));
   const result=await h.coordinator.handleInteraction({kind:"command",interactionId:"ix-read",interactionToken:"dummy-read",receivedByBot:"paperclip",guildId:TEST_IDS.guildId,channelId:TEST_IDS.parentChannelId,userId:TEST_IDS.ownerDiscordUserId,commandName:"task",options:{project:"demo",mode:"develop",request:"recover me"}});
   expect(result.ok).toBe(false);
   expect(h.discord.threads.size).toBe(1);
   expect(h.fakePaperclip.issues.size).toBe(1);
   await h.coordinator.recoverOnStartup();
   expect(h.store.getThreadBindingByThreadId([...h.discord.threads.keys()][0]!)?.rootIssueId).toBe([...h.fakePaperclip.issues.keys()][0]);
 } finally {h.store.close()}
});
