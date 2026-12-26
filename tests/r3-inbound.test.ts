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
it("R3: a later live gateway reply must not skip an earlier Discord-only instruction during REST recovery",async()=>{
    const h=await setup();
    try {
        h.discord.seedMessageInChannel({
            id:h.discord.nextSnowflake(),channelId:h.thread,guildId:TEST_IDS.guildId,
            content:"r3-missed",author:{id:TEST_IDS.ownerDiscordUserId,username:"Owner",bot:false},
            mentions:[],timestamp:h.clock.nowIso()
        });
        await reply(h,"r3-later");
        await h.coordinator.recoverOnStartup();
        await h.coordinator.backfillInboundThreads();
        const rows=await h.fakePaperclip.listComments(h.id);
        expect(rows.filter(c=>c.body.includes("r3-later"))).toHaveLength(1);
        expect(rows.filter(c=>c.body.includes("r3-missed"))).toHaveLength(1);
    } finally {h.store.close();}
});
it("R3: REST backfill must not write into a moved project when the recovery scope check is temporarily unavailable",async()=>{
    const h=await setup();
    try {
        vi.spyOn(h.fakePaperclip,"postComment").mockRejectedValueOnce(new Error("temporary outage"));
        await reply(h,"r3-scope").catch(()=>undefined);
        h.fakePaperclip.issues.get(h.id)!.projectId="00000000-0000-4000-8000-000000000399";
        vi.spyOn(h.fakePaperclip,"getIssue").mockRejectedValueOnce(new Error("temporary read outage"));
        await h.coordinator.backfillInboundThreads();
        const rows=await h.fakePaperclip.listComments(h.id);
        expect(rows.filter(c=>c.body.includes("r3-scope"))).toHaveLength(0);
    } finally {h.store.close();}
});
it("R3: one transient delegated-child lookup error must not create a duplicate child task",async()=>{
    const h=makeHarness();
    h.fakePaperclip.deferConcurrentExecutionOnSameIssue=true;
    try {
        const task = await h.coordinator.handleInteraction({ kind: "command", interactionId: "ix-independent", interactionToken: "test-only", receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId, userId: TEST_IDS.ownerDiscordUserId, commandName: "task", options: { project: "demo", mode:"discuss", request: "Example task" } });
        const id=task.issueId!,thread=task.threadId!;
        const original=h.store.getActiveDelegatedChildTask(id,actor.agentId)!.childIssueId;
        const read=h.fakePaperclip.getIssue.bind(h.fakePaperclip);
        let fault=true;
        vi.spyOn(h.fakePaperclip,'getIssue').mockImplementation(async(key)=>{
            if(key===original&&fault){fault=false;throw new Error("temporary read outage");}
            return read(key);
        });
        await reply({...h,id,thread},"r3-mention",true).catch(()=>undefined);
        expect(fault).toBe(false);
        const children=[...h.fakePaperclip.issues.values()].filter(i=>i.parentId===id&&i.assigneeAgentId===actor.agentId);
        expect(children.map(c=>c.id)).toEqual([original]);
    } finally {h.store.close();}
});
