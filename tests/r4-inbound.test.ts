import { expect, it } from "vitest";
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

for (const commandName of ["status","pause","resume"] as const) {
    it("R4: /"+commandName+" must respect live project scope after a task is moved", async () => {
        const h=await setup();
        try {
            const issue=h.fakePaperclip.issues.get(h.id)!;
            issue.projectId="00000000-0000-4000-8000-000000000399";
            const newAgent="00000000-0000-4000-8000-000000000398";
            issue.assigneeAgentId=newAgent;
            if(commandName==="resume") await h.fakePaperclip.pauseIssueTree(h.id, "hold by new project");
            const result=await h.coordinator.handleInteraction({
                kind:"command",interactionId:"ix-after-move",interactionToken:"dummy-after-move",
                receivedByBot:"paperclip", guildId:TEST_IDS.guildId, channelId:h.thread,
                userId:TEST_IDS.ownerDiscordUserId, commandName,options:{}
            });
            if(commandName==="status") {
                const edit=h.discord.interactionEdits.at(-1)!;
                expect.soft(edit.content).not.toContain(newAgent);
            } else {
                const state=await h.fakePaperclip.getTreeControlState(h.id);
                expect.soft(state.paused).toBe(commandName==="resume");
            }
            expect(result.ok).toBe(false);
        } finally { h.store.close(); }
    });
}
