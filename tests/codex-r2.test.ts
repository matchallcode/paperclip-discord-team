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
type Harness = Awaited<ReturnType<typeof setup>>;
function reply(h: Harness, content: string, mention = false) {
    const message = h.discord.seedMessageInChannel({
        id: h.discord.nextSnowflake(),
        channelId: h.thread,
        guildId: TEST_IDS.guildId,
        content: mention ? "<@" + actor.userId + "> " + content : content,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: mention ? [{ id: actor.userId, username: "Codex", bot: true }] : [],
        timestamp: h.clock.nowIso()
    });
    return h.coordinator.handleInboundMessage({
        message, receivedByBot: "paperclip", receiverHasMessageContentIntent: true
    });
}

it("R2-1: a child task's own commit must not replace the reviewed parent commit", async () => {
    const h = await setup();
    try {
        h.fakePaperclip.submitDeveloperForReview(h.id, developer.agentId, "[share] base_sha=1111111 head_sha=aaaa111");
        h.fakePaperclip.submitReviewerDecision(h.id, actor.agentId, "approve", "[share] Review passed");
        await h.coordinator.syncAllThreads();
        expect(h.store.getThreadBindingByThreadId(h.thread)?.candidateHeadSha).toBe("aaaa111");
        const child = h.fakePaperclip.createSubtask({rootIssueId:h.id,title:"Separate example project notes"});
        h.fakePaperclip.addServerComment(child.id, {
            authorAgentId: actor.agentId, body: "[share] Example repo head_sha=bbbb222"
        });
        await h.coordinator.syncAllThreads();
        await h.coordinator.syncAllThreads();
        expect.soft(h.store.getThreadBindingByThreadId(h.thread)?.candidateHeadSha).toBe("aaaa111");
        expect([...new Set(h.store.listOpenApprovalChallengesForIssue(h.id).map(c=>c.candidateSha))]).toEqual(["aaaa111"]);
    } finally { h.store.close(); }
});

it("R2-2: a successful newer message must not hide an earlier failed human instruction",async()=>{
    const h = await setup();
    try {
        vi.spyOn(h.fakePaperclip,"postComment").mockRejectedValueOnce(new Error("temporary outage"));
        await reply(h,"r2-first").catch(()=>undefined);
        await reply(h,"r2-second");
        await h.coordinator.recoverOnStartup();
        await h.coordinator.backfillInboundThreads();
        const rows = await h.fakePaperclip.listComments(h.id);
        expect(rows.filter(c=>c.body.includes("r2-second"))).toHaveLength(1);
        expect(rows.filter(c=>c.body.includes("r2-first"))).toHaveLength(1);
    } finally { h.store.close(); }
});

it("R2-3: a mention cannot wake an ordinary unbound sibling task owned by the same agent",async()=>{
    const h = await setup("discuss");
    try {
        const unrelated = h.fakePaperclip.createSubtask({
            rootIssueId:h.id, title:"Separate work item", assigneeAgentId:actor.agentId
        });
        const before=h.fakePaperclip.wakeupCalls.length;
        await reply(h,"Please clarify the parent discussion",true);
        const targets=h.fakePaperclip.wakeupCalls.slice(before).map(w=>w.issueId);
        expect(targets).not.toContain(unrelated.id);
    } finally { h.store.close(); }
});

it("R2-4: pause acknowledges Discord before a slow backend operation finishes",async()=>{
    const h=await setup();
    try {
        let elapsed=0;
        const times:number[]=[];
        const pause=h.fakePaperclip.pauseIssueTree.bind(h.fakePaperclip);
        vi.spyOn(h.fakePaperclip,"pauseIssueTree").mockImplementation(async(...args)=>{
            elapsed+=3100;
            return pause(...args);
        });
        const ack=h.discord.respondToInteraction.bind(h.discord);
        vi.spyOn(h.discord,"respondToInteraction").mockImplementation(async(...args)=>{
            times.push(elapsed);
            return ack(...args);
        });
        await h.coordinator.handleInteraction({
            kind:"command", interactionId:"ix-slow",interactionToken:"dummy",
            receivedByBot:"paperclip",guildId:TEST_IDS.guildId,channelId:h.thread,
            userId:TEST_IDS.ownerDiscordUserId,commandName:"pause",options:{}
        });
        expect(h.store.getThreadBindingByThreadId(h.thread)?.status).toBe("paused");
        expect(times[0]).toBeLessThan(3000);
    } finally { h.store.close(); }
});

it("R2-5: a transient round-two dispatch failure must not lose both recipients",async()=>{
    const h=await setup("discuss");
    try {
        const before=h.fakePaperclip.wakeupCalls.length;
        for (const bot of [actor,developer]) {
            h.fakePaperclip.addServerComment(h.id,{
                authorAgentId:bot.agentId,
                body:"[share] Independent finding from "+bot.agentId
            });
        }
        const dispatch=vi.spyOn(h.fakePaperclip,"wakeAgent")
            .mockRejectedValueOnce(new Error("temporary 503 before acceptance"));
        await h.coordinator.syncThread(h.thread).catch(()=>undefined);
        expect(dispatch).toHaveBeenCalled();
        await h.coordinator.recoverOnStartup();
        await h.coordinator.syncAllThreads({forceRescan:true});
        const delivered=h.fakePaperclip.wakeupCalls.slice(before).map(w=>w.agentId).sort();
        expect(delivered).toEqual([actor.agentId,developer.agentId].sort());
    } finally {h.store.close();}
});
