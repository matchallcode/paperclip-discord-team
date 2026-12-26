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

for (const timing of ["control","before-sync","after-enqueue"] as const) {
  it("R4: project reassignment must prevent delivery into the old thread: "+timing, async()=>{
    const h=await setup();
    try {
      const root=h.fakePaperclip.issues.get(h.id)!;
      const move=()=>{root.projectId="00000000-0000-4000-8000-000000000399"};
      if(timing==="before-sync") move();
      const marker="R4_OUTBOUND_DEMO";
      h.fakePaperclip.addServerComment(h.id,{
        authorAgentId:TEST_IDS.bots.antigravity.agentId,
        body:"[share] "+marker
      });
      await h.coordinator.syncThread(h.thread);
      if(timing==="after-enqueue"){
        expect(h.store.listOutboxForThread(h.thread).some(x=>x.status==="pending")).toBe(true);
        move();
      }
      await h.coordinator.drainOutbox();
      const deliveries=(h.discord.messagesByChannel.get(h.thread)??[]).filter(m=>m.content.includes(marker));
      expect(deliveries.length).toBe(timing==="control"?1:0);
    } finally {h.store.close()}
  });
}
