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
async function setup() {
    const h = makeHarness();
    const task = await h.coordinator.handleInteraction({ kind: "command", interactionId: "ix-independent", interactionToken: "test-only", receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId, userId: TEST_IDS.ownerDiscordUserId, commandName: "task", options: { project: "demo", mode: "develop", request: "Example task" } });
    return { ...h, id: task.issueId!, thread: task.threadId! };
}
it("A02/A05: offline backlog must survive startup and repeat scans", async () => {
    const { id, thread, store, fakePaperclip, coordinator } = await setup();
    try {
        const ids = new Set<string>();
        for (let i = 0; i < 201; i++)
            ids.add(fakePaperclip.addServerComment(id, { authorAgentId: TEST_IDS.bots.codex.agentId, body: "[share] unique " + i, createdAt: new Date(Date.UTC(2026, 11, 25, 12, 0, i)).toISOString() }).id);
        await coordinator.recoverOnStartup();
        for (let n = 0; n < 4; n++)
            await coordinator.syncThread(thread, { forceRescan: true });
        const rows = store.listOutboxForThread(thread);
        expect(new Set(rows.filter(r => ids.has(r.commentId)).map(r => r.commentId)).size).toBe(201);
    }
    finally {
        store.close();
    }
});
it("A09: simultaneous delivery creates one thread", async () => {
    const { store, discord, coordinator, fakePaperclip, clock } = makeHarness();
    try {
        const bots = [TEST_IDS.bots.codex, TEST_IDS.bots.antigravity];
        const message = { id: discord.nextSnowflake(), channelId: TEST_IDS.parentChannelId, guildId: TEST_IDS.guildId, content: bots.map(b => "<@" + b.userId + ">").join(" ") + " discuss design", author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false }, mentions: bots.map(b => ({ id: b.userId, username: "Agent", bot: true })), timestamp: clock.nowIso() };
        const received = await Promise.allSettled((["codex", "antigravity", "paperclip"] as const).map(receivedByBot => coordinator.handleInboundMessage({ message, receivedByBot, receiverHasMessageContentIntent: true })));
        expect([fakePaperclip.issues.size, discord.threads.size, fakePaperclip.wakeupCalls.length, received.filter(r => r.status === "rejected").length]).toEqual([1, 1, 2, 0]);
    }
    finally {
        store.close();
    }
});
it("A07: approval delivery through polling without test-only manual trigger", async () => {
    const { store, coordinator, id, fakePaperclip, discord } = await setup();
    try {
        fakePaperclip.submitDeveloperForReview(id, TEST_IDS.bots.antigravity.agentId, "[share] base_sha=1111111 head_sha=aaaa111");
        fakePaperclip.submitReviewerDecision(id, TEST_IDS.bots.codex.agentId, "approve", "[share] Code review passed");
        const spy = vi.spyOn(discord, "postMessage");
        for (let n = 0; n < 2; n++) {
            await coordinator.syncAllThreads();
            await coordinator.drainOutbox();
        }
        expect(spy.mock.calls.filter(c => JSON.stringify(c).includes("pdt:approval:"))).toHaveLength(1);
    }
    finally {
        store.close();
    }
});
it("Paperclip v2026.1221.0: wake payload and 202 skipped must agree", async () => {
    let body: any;
    const api = new PaperclipHttpClient({ baseUrl: "http://127.0.0.1", boardToken: "test-only", fetchImpl: async (_, init) => {
            if (init?.method === "PATCH")
                return Response.json({ id: "demo" });
            body = JSON.parse(String(init?.body));
            return Response.json({ status: "skipped", reason: "wakeup_skipped", issueId: null, executionRunId: null }, { status: 202 });
        } });
    const r = await api.assignAndWake("demo", "agent");
    expect.soft(body?.payload?.issueId).toBe("demo");
    expect(r.woken).toBe(false);
});
it("Paperclip v2026.1221.0: external hold and partial release", async () => {
    const api = new PaperclipHttpClient({ baseUrl: "http://127.0.0.1", boardToken: "test-only", fetchImpl: async (_, init) => {
            if (init?.method === "GET")
                return Response.json({ activePauseHold: { holdId: "held", issueId: "demo", rootIssueId: "demo", mode: "pause", isRoot: true, reason: null, releasePolicy: null } });
            return Response.json({ id: "held", status: "released", wakeFailures: [{ issueId: "demo", error: "unavailable" }] });
        } });
    const s = await api.getTreeControlState("demo");
    expect.soft([s.paused, s.activeHoldId]).toEqual([true, "held"]);
    const r = await api.releaseIssueTreeHold("demo", "held", { wakeAgents: true });
    expect(r.wokeAgents).toBe(false);
});
