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
it("R4: a pending /task must not be created and promoted in a different project after alias remapping", async () => {
  const h = makeHarness();
  try {
    vi.spyOn(h.fakePaperclip, "createIssue").mockRejectedValueOnce(new Error("service unavailable before create"));
    const result = await h.coordinator.handleInteraction({
      kind: "command", interactionId: "ix-remap", interactionToken: "dummy",
      receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId, commandName: "task",
      options: {project: "demo", mode: "develop", request: "Change project A only"}
    });
    expect(result.ok).toBe(false);
    expect(h.discord.threads.size).toBe(1);
    expect(h.fakePaperclip.issues.size).toBe(0);
    const reconfigured = structuredClone(h.config);
    const otherId = "00000000-0000-4000-8000-000000000399";
    reconfigured.projects.demo!.projectId = otherId;
    reconfigured.projects.demo!.repoAlias = "other-repo";
    const restarted = new TeamCoordinator({
      config: reconfigured, store: h.store, discord: h.discord,
      paperclip: h.paperclip, env:h.env, now:h.clock.now
    });
    await restarted.recoverOnStartup();
    expect.soft([...h.fakePaperclip.issues.values()].filter(i => i.projectId === otherId).map(i => i.status)).toEqual([]);
    expect(h.fakePaperclip.wakeupCalls).toHaveLength(0);
  } finally { h.store.close(); }
});
